import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { createServerOnlyFn } from "@tanstack/react-start";
import type { ChatCompletionTool } from "openai/resources/index.mjs";
import { findContainerIdForProject } from "#/lib/repositories/project.repo";
import {
	getMcpTargetForProject,
	registerVmEvictionHook,
} from "#/lib/sandbox/service.server";

const MCP_IDLE_TTL_MS = 10 * 60 * 1000;
const MCP_SWEEP_INTERVAL_MS = 60 * 1000;
const MCP_CONNECT_RETRY_DELAYS_MS = [500, 1000, 2000] as const;
const TOOL_CALL_TIMEOUT_MS = 60_000;
const TOOL_OUTPUT_MAX_CHARS = 3000;
const TOOL_OUTPUT_HEAD_CHARS = 1000;
const TOOL_OUTPUT_TAIL_CHARS = 2000;

interface McpCacheEntry {
	client: Client;
	openai_tools: ChatCompletionTool[];
	lastUsed: number;
}

const mcpCache = new Map<number, McpCacheEntry>();
const inFlightConnects = new Map<
	number,
	Promise<{ client: Client; openai_tools: ChatCompletionTool[] }>
>();
let evictionSweepStarted = false;

function ensureCacheEvictionSweepStarted(): void {
	if (evictionSweepStarted) return;
	evictionSweepStarted = true;
	registerVmEvictionHook(evictMcpClient);
	const timer = setInterval(() => {
		const now = Date.now();
		for (const [prjId, entry] of mcpCache.entries()) {
			if (now - entry.lastUsed >= MCP_IDLE_TTL_MS) {
				mcpCache.delete(prjId);
				void entry.client.close().catch(() => {});
			}
		}
	}, MCP_SWEEP_INTERVAL_MS);
	timer.unref?.();
}

export async function evictMcpClient(prjId: number): Promise<void> {
	const entry = mcpCache.get(prjId);
	if (!entry) return;
	mcpCache.delete(prjId);
	await entry.client.close().catch(() => {});
}

async function mcpConnect(
	mcpUrl: string,
	name?: string,
	authToken?: string,
): Promise<Client> {
	let lastError: unknown;
	const requestInit: RequestInit | undefined = authToken
		? { headers: { Authorization: `Bearer ${authToken}` } }
		: undefined;

	for (
		let attempt = 0;
		attempt < MCP_CONNECT_RETRY_DELAYS_MS.length;
		attempt++
	) {
		const client = new Client(
			{ name: `aio-client-${name ?? "default"}`, version: "1.0" },
			{ capabilities: {} },
		);

		const httpTransport = new StreamableHTTPClientTransport(
			new URL(mcpUrl),
			requestInit ? { requestInit } : undefined,
		);
		try {
			await client.connect(httpTransport);
			return client;
		} catch {
			await httpTransport.close().catch(() => {});

			const sseTransport = new SSEClientTransport(
				new URL(mcpUrl.replace("/mcp", "/mcp/sse")),
				requestInit ? { requestInit } : undefined,
			);
			try {
				await client.connect(sseTransport);
				return client;
			} catch (sseError) {
				await sseTransport.close().catch(() => {});
				await client.close().catch(() => {});
				lastError = sseError;
			}
		}

		if (attempt < MCP_CONNECT_RETRY_DELAYS_MS.length - 1) {
			await new Promise((resolve) =>
				setTimeout(resolve, MCP_CONNECT_RETRY_DELAYS_MS[attempt]),
			);
		}
	}

	throw lastError instanceof Error
		? lastError
		: new Error(`Failed to connect to MCP at ${mcpUrl}: ${String(lastError)}`);
}

export function truncateToolOutput(text: string): string {
	if (text.length <= TOOL_OUTPUT_MAX_CHARS) {
		return text;
	}
	const omitted = text.length - TOOL_OUTPUT_HEAD_CHARS - TOOL_OUTPUT_TAIL_CHARS;
	return (
		text.slice(0, TOOL_OUTPUT_HEAD_CHARS) +
		`\n...[truncated ${omitted} chars]...\n` +
		text.slice(-TOOL_OUTPUT_TAIL_CHARS)
	);
}

export async function callTool(
	client: Client,
	name: string,
	args: Record<string, unknown>,
	options?: { timeoutMs?: number; signal?: AbortSignal } | number,
): Promise<string> {
	const timeoutMs =
		typeof options === "number"
			? options
			: (options?.timeoutMs ?? TOOL_CALL_TIMEOUT_MS);
	const externalSignal =
		typeof options === "object" ? options?.signal : undefined;

	if (externalSignal?.aborted) {
		throw externalSignal.reason instanceof Error
			? externalSignal.reason
			: new Error(`Tool "${name}" was aborted`);
	}

	const abortController = new AbortController();
	let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
	let onExternalAbort: (() => void) | undefined;

	const timeoutPromise = new Promise<never>((_, reject) => {
		timeoutHandle = setTimeout(() => {
			abortController.abort();
			reject(new Error(`Tool "${name}" timed out after ${timeoutMs}ms`));
		}, timeoutMs);
	});

	const abortPromise = externalSignal
		? new Promise<never>((_, reject) => {
				onExternalAbort = () => {
					abortController.abort(externalSignal.reason);
					reject(
						externalSignal.reason instanceof Error
							? externalSignal.reason
							: new Error(`Tool "${name}" was aborted`),
					);
				};
				externalSignal.addEventListener("abort", onExternalAbort, {
					once: true,
				});
			})
		: null;

	try {
		const racers = [
			client.callTool({ name, arguments: args }, undefined, {
				signal: abortController.signal,
				timeout: timeoutMs,
			}),
			timeoutPromise,
			...(abortPromise ? [abortPromise] : []),
		];
		const result = await Promise.race(racers);

		const parts = Array.isArray(result.content)
			? (result.content as Array<{
					type: string;
					text?: string;
					data?: string;
				}>)
			: [];

		const text = parts
			.map((p) =>
				p.type === "image"
					? `[image ${p.data?.length ?? 0} bytes]`
					: (p.text ?? ""),
			)
			.join("\n");

		const prefixed = result.isError ? `[Tool Error] ${text}` : text;
		return truncateToolOutput(prefixed);
	} finally {
		if (timeoutHandle !== undefined) {
			clearTimeout(timeoutHandle);
		}
		if (externalSignal && onExternalAbort) {
			externalSignal.removeEventListener("abort", onExternalAbort);
		}
	}
}

export const getMcpClientAndTools = createServerOnlyFn(
	async (
		prjId: number,
		userId?: string,
	): Promise<{ client: Client; openai_tools: ChatCompletionTool[] }> => {
		const cached = mcpCache.get(prjId);
		if (cached) {
			if (Date.now() - cached.lastUsed >= MCP_IDLE_TTL_MS) {
				await evictMcpClient(prjId);
			} else {
				if (userId !== undefined) {
					const containerId = await findContainerIdForProject(prjId, userId);
					if (!containerId) {
						throw new Error("Container not found or access denied");
					}
				}
				cached.lastUsed = Date.now();
				return { client: cached.client, openai_tools: cached.openai_tools };
			}
		}

		const pending = inFlightConnects.get(prjId);
		if (pending) {
			if (userId !== undefined) {
				const containerId = await findContainerIdForProject(prjId, userId);
				if (!containerId) {
					throw new Error("Container not found or access denied");
				}
			}
			return await pending;
		}

		const connectPromise = (async () => {
			const { mcpUrl, authToken } = await getMcpTargetForProject(prjId, userId);
			const client = await mcpConnect(mcpUrl, String(prjId), authToken);
			try {
				const { tools: mcpTools } = await client.listTools();
				const openai_tools: ChatCompletionTool[] = mcpTools.map((t: Tool) => ({
					type: "function" as const,
					function: {
						name: t.name,
						description: t.description ?? t.name,
						parameters: (t.inputSchema ?? {}) as Record<string, unknown>,
					},
				}));
				console.log(
					`✓ MCP connected  ${mcpTools.length} tools: ${mcpTools.map((t) => t.name).join("  ")}\n`,
				);

				const previous = mcpCache.get(prjId);
				if (previous && previous.client !== client) {
					void previous.client.close().catch(() => {});
				}
				ensureCacheEvictionSweepStarted();
				mcpCache.set(prjId, {
					client,
					openai_tools,
					lastUsed: Date.now(),
				});

				return { client, openai_tools };
			} catch (err) {
				await client.close().catch(() => {});
				throw err;
			}
		})();

		inFlightConnects.set(prjId, connectPromise);
		try {
			return await connectPromise;
		} finally {
			if (inFlightConnects.get(prjId) === connectPromise) {
				inFlightConnects.delete(prjId);
			}
		}
	},
);
