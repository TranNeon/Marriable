import { createFileRoute } from "@tanstack/react-router";
import type { ChatCompletionMessageParam } from "openai/resources/index.mjs";
import * as z from "zod";
import { runAgentLoop } from "#/lib/agent/agent-loop";
import { acquireHistoryLock } from "#/lib/agent/history-lock";
import { apiAuthMiddleware } from "#/lib/authMiddleware";
import {
	buildPublishAiTools,
	executePlatformTool,
	isPlatformTool,
} from "#/lib/cloudflare-publish.server";
import { UNTITLED } from "#/lib/crud/llmHistory";
import { getLlm } from "#/lib/llm";
import { callTool, getMcpClientAndTools } from "#/lib/mcp-client.server";
import {
	findHistoryForUser,
	updateHistoryContent,
	updateHistoryName,
} from "#/lib/repositories/history.repo";

export { compactMessagesForLlm } from "#/lib/agent/compaction";

const KEEP_ALIVE_INTERVAL_MS = 15_000;

const chatInputSchema = z.object({
	historyId: z.coerce.number().int().positive(),
	msg: z.string().trim().min(1, "Message cannot be empty"),
});

function jsonError(status: number, error: string, details?: unknown) {
	return new Response(
		JSON.stringify(details ? { error, details } : { error }),
		{
			status,
			headers: { "Content-Type": "application/json" },
		},
	);
}

async function parseChatBody(request: Request) {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return {
			ok: false as const,
			response: jsonError(400, "Invalid JSON body"),
		};
	}

	const parsed = chatInputSchema.safeParse(body);
	if (!parsed.success) {
		return {
			ok: false as const,
			response: jsonError(
				400,
				"Invalid request parameters",
				parsed.error.flatten(),
			),
		};
	}

	return { ok: true as const, data: parsed.data };
}

async function handleChatRequest({
	request,
	context,
}: {
	request: Request;
	context: { user: { id: string } };
}) {
	const parsedInput = await parseChatBody(request);
	if (!parsedInput.ok) {
		return parsedInput.response;
	}

	const { historyId, msg } = parsedInput.data;
	const userId = context.user.id;

	const oldHist = await findHistoryForUser(historyId, userId);
	if (!oldHist || !oldHist.content || !oldHist.projectId) {
		return jsonError(404, "History not found or access denied");
	}

	const releaseLock = acquireHistoryLock(historyId);
	if (!releaseLock) {
		return jsonError(
			409,
			"A response is already streaming for this chat session.",
		);
	}

	const prjId = oldHist.projectId;
	const historyContent: ChatCompletionMessageParam[] = [
		...oldHist.content,
		{ role: "user", content: msg },
	];

	const abortController = new AbortController();
	const onRequestAbort = () => {
		abortController.abort();
	};
	let abortListenerAttached = false;
	let streamStarted = false;

	try {
		if (oldHist.name === UNTITLED) {
			await updateHistoryName(historyId, msg.slice(0, 255));
		}

		if (request.signal.aborted) {
			abortController.abort();
		} else {
			request.signal.addEventListener("abort", onRequestAbort, { once: true });
			abortListenerAttached = true;
		}

		const encoder = new TextEncoder();

		const stream = new ReadableStream<Uint8Array>({
			async start(controller) {
				streamStarted = true;
				let streamClosed = false;
				let doneSent = false;
				let latestMessages: ChatCompletionMessageParam[] = historyContent;
				let dirty = true;

				const safeEnqueue = (payload: string) => {
					if (abortController.signal.aborted || streamClosed) return;
					try {
						controller.enqueue(encoder.encode(payload));
					} catch {
						abortController.abort();
					}
				};

				const keepAliveInterval = setInterval(() => {
					safeEnqueue(": keep-alive\n\n");
				}, KEEP_ALIVE_INTERVAL_MS);

				try {
					if (abortController.signal.aborted) return;

					const llm = getLlm();
					const { client: mcp, openai_tools: mcpTools } =
						await getMcpClientAndTools(prjId, userId);
					const tools = [...mcpTools, ...buildPublishAiTools()];

					const streamCompletion = (
						messages: ChatCompletionMessageParam[],
						signal: AbortSignal,
					) =>
						llm.chat.completions.create(
							{
								model: process.env.LLM_MODEL || "deepseek-chat",
								messages,
								tools,
								stream: true,
							},
							{ signal },
						);

					const runTool = (
						name: string,
						args: Record<string, unknown>,
						signal: AbortSignal,
					) =>
						isPlatformTool(name)
							? executePlatformTool(name, args, { prjId, userId })
							: callTool(mcp, name, args, { signal });

					for await (const event of runAgentLoop(historyContent, {
						streamCompletion,
						runTool,
						signal: abortController.signal,
					})) {
						switch (event.type) {
							case "delta":
								safeEnqueue(
									`data:${JSON.stringify({ content: event.content })}\n\n`,
								);
								break;
							case "tool":
								safeEnqueue(
									`event: tool\ndata:${JSON.stringify({
										name: event.name,
										status: event.status,
										result: event.result,
									})}\n\n`,
								);
								break;
							case "persist":
								latestMessages = event.messages;
								dirty = true;
								await updateHistoryContent(historyId, latestMessages);
								dirty = false;
								break;
							case "error":
								safeEnqueue(
									`event: error\ndata:${JSON.stringify({ error: event.error })}\n\n`,
								);
								break;
							case "done":
								doneSent = true;
								safeEnqueue("event: done\ndata: {}\n\n");
								break;
						}
					}
				} catch (error) {
					if (!abortController.signal.aborted) {
						const message =
							error instanceof Error ? error.message : String(error);
						safeEnqueue(
							`event: error\ndata:${JSON.stringify({ error: message })}\n\n`,
						);
					}
				} finally {
					clearInterval(keepAliveInterval);
					request.signal.removeEventListener("abort", onRequestAbort);

					if (dirty) {
						await updateHistoryContent(historyId, latestMessages).catch(
							(err) => {
								console.error("Failed to flush LLM history:", err);
							},
						);
					}

					if (!streamClosed) {
						if (!doneSent && !abortController.signal.aborted) {
							safeEnqueue("event: done\ndata: {}\n\n");
						}
						streamClosed = true;
						try {
							controller.close();
						} catch {
							// Stream already closed or errored
						}
					}

					releaseLock();
				}
			},
			cancel() {
				abortController.abort();
			},
		});

		return new Response(stream, {
			headers: {
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
				"Content-Type": "text/event-stream",
				"X-Accel-Buffering": "no",
			},
		});
	} catch (error) {
		if (!streamStarted) {
			if (abortListenerAttached) {
				request.signal.removeEventListener("abort", onRequestAbort);
			}
			releaseLock();
		}
		throw error;
	}
}

export const Route = createFileRoute("/api/sse/chat")({
	server: {
		middleware: [apiAuthMiddleware],
		handlers: ({ createHandlers }) =>
			createHandlers({
				POST: handleChatRequest,
			}),
	},
});
