import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { createServerOnlyFn } from "@tanstack/react-start";
import type Docker from "dockerode";
import type { ChatCompletionTool } from "openai/resources/index.mjs";
import { getAssociatedContainer } from "./crud/project";
import {
	createK8sSandbox,
	deleteK8sVm,
	getK8sContainersStateMap,
	getK8sVmStatus,
	isK8sContainerId,
	parseK8sContainerId,
	restartK8sVm,
	startK8sVm,
	stopK8sVm,
} from "./k8s-sandbox.server";

const SANDBOX_IMAGE =
	process.env.SANDBOX_IMAGE || "ghcr.io/agent-infra/sandbox:latest";
const MCP_IDLE_TTL_MS = 10 * 60 * 1000;
const MCP_SWEEP_INTERVAL_MS = 60 * 1000;
// Disabled by default (0): newly created VMs stay running indefinitely until explicitly stopped/deleted.
// Set VM_IDLE_TIMEOUT_MS > 0 in env only if auto-stopping idle VMs is desired.
const VM_IDLE_TIMEOUT_MS = Number(process.env.VM_IDLE_TIMEOUT_MS ?? 0);
const VM_SWEEP_INTERVAL_MS = 60 * 1000;
const SANDBOX_READY_TIMEOUT_MS = 20_000;
const MCP_CONNECT_RETRY_DELAYS_MS = [500, 1000, 2000] as const;
const TOOL_CALL_TIMEOUT_MS = 60_000;
const TOOL_OUTPUT_MAX_CHARS = 3000;
const TOOL_OUTPUT_HEAD_CHARS = 1000;
const TOOL_OUTPUT_TAIL_CHARS = 2000;

export type SandboxProvider = "kubernetes" | "docker";

export function getSandboxProvider(): SandboxProvider {
	const explicit = process.env.SANDBOX_PROVIDER?.toLowerCase();
	if (explicit === "kubernetes" || explicit === "k8s") return "kubernetes";
	if (explicit === "docker") return "docker";
	if (process.env.KUBE_API_URL || process.env.KUBE_NAMESPACE) {
		return "kubernetes";
	}
	return "docker";
}

export type VmState =
	| "running"
	| "stopped"
	| "paused"
	| "restarting"
	| "missing"
	| "error";

export interface VmLifecycleInfo {
	state: VmState;
	containerId: string | null;
	accessUrl: string | null;
	hostname?: string | null;
	startedAt: string | null;
	lastActiveAt: number | null;
	image: string | null;
	memoryLimitMb: number | null;
	storageSize?: string | null;
	storageBound?: boolean;
	provider?: SandboxProvider;
	nodeName?: string | null;
	error?: string;
}

interface McpCacheEntry {
	client: Client;
	openai_tools: ChatCompletionTool[];
	lastUsed: number;
}

const mcpCache = new Map<number, McpCacheEntry>();
const vmActivity = new Map<
	number,
	{ containerId: string; lastActiveAt: number }
>();

export function touchVmActivity(prjId: number, containerId?: string): void {
	const existing = vmActivity.get(prjId);
	const resolvedId = containerId ?? existing?.containerId;
	if (!resolvedId) return;
	vmActivity.set(prjId, {
		containerId: resolvedId,
		lastActiveAt: Date.now(),
	});
}

function startCacheEvictionSweep() {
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

function startVmIdleReaper() {
	if (!Number.isFinite(VM_IDLE_TIMEOUT_MS) || VM_IDLE_TIMEOUT_MS <= 0) return;
	const timer = setInterval(async () => {
		const now = Date.now();
		for (const [prjId, entry] of vmActivity.entries()) {
			if (now - entry.lastActiveAt < VM_IDLE_TIMEOUT_MS) continue;
			vmActivity.delete(prjId);
			try {
				await evictMcpClient(prjId);
				if (isK8sContainerId(entry.containerId)) {
					await stopK8sVm(prjId, entry.containerId);
					console.log(
						`[vm-lifecycle] Auto-stopped idle K8s VM for project ${prjId}`,
					);
				} else {
					const docker = await getDocker();
					const container = docker.getContainer(entry.containerId);
					const info = await container.inspect();
					if (info.State.Running) {
						await container.stop({ t: 5 });
						console.log(
							`[vm-lifecycle] Auto-stopped idle Docker VM for project ${prjId}`,
						);
					}
				}
			} catch {
				// Container/pod may already be stopped/removed
			}
		}
	}, VM_SWEEP_INTERVAL_MS);
	timer.unref?.();
}

startCacheEvictionSweep();
startVmIdleReaper();

export async function evictMcpClient(prjId: number): Promise<void> {
	const entry = mcpCache.get(prjId);
	if (!entry) return;
	mcpCache.delete(prjId);
	await entry.client.close().catch(() => {});
}

let _docker: Docker;
export const getDocker = async (): Promise<Docker> => {
	if (!_docker) {
		const { default: DockerClient } = await import("dockerode");
		const dockerHost = process.env.DOCKER_HOST?.trim();
		if (
			dockerHost &&
			(dockerHost.startsWith("tcp://") ||
				dockerHost.startsWith("http://") ||
				dockerHost.startsWith("https://"))
		) {
			const parsed = new URL(dockerHost.replace(/^tcp:\/\//, "http://"));
			_docker = new DockerClient({
				host: parsed.hostname,
				port: parsed.port ? Number(parsed.port) : 2375,
				protocol: parsed.protocol === "https:" ? "https" : "http",
			});
		} else {
			_docker = new DockerClient();
		}
	}
	return _docker;
};

function getSandboxPublicHost(): string {
	return process.env.SANDBOX_PUBLIC_HOST?.trim() || "localhost";
}

async function lookupAssociatedContainer(
	prjId: number,
	userId?: string,
): Promise<string | null> {
	const fn = getAssociatedContainer as (
		prjId: number,
		userId?: string,
	) => Promise<string | null>;
	return fn(prjId, userId);
}

async function mcpConnect(mcp_url: string, name?: string): Promise<Client> {
	let lastError: unknown;

	for (
		let attempt = 0;
		attempt < MCP_CONNECT_RETRY_DELAYS_MS.length;
		attempt++
	) {
		const client = new Client(
			{ name: `aio-client-${name ?? "default"}`, version: "1.0" },
			{ capabilities: {} },
		);

		const httpTransport = new StreamableHTTPClientTransport(new URL(mcp_url));
		try {
			await client.connect(httpTransport);
			return client;
		} catch {
			await httpTransport.close().catch(() => {});

			const sseTransport = new SSEClientTransport(
				new URL(mcp_url.replace("/mcp", "/mcp/sse")),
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
		: new Error(`Failed to connect to MCP at ${mcp_url}: ${String(lastError)}`);
}

// ── tool call via MCP ─────────────────────────────────────────────────────────
function extractMappedPort(
	info: Docker.ContainerInspectInfo,
	targetPort: number,
): number | undefined {
	const bindings = info.NetworkSettings?.Ports?.[`${targetPort}/tcp`];
	if (bindings && bindings.length > 0) {
		return parseInt(bindings[0].HostPort, 10);
	}
	return undefined;
}

export async function getContainerAcessURL(
	prjId: number,
	userId?: string,
): Promise<string> {
	const containerId = await lookupAssociatedContainer(prjId, userId);
	if (!containerId) {
		throw new Error("Container not found or access denied");
	}

	if (isK8sContainerId(containerId)) {
		let info = await getK8sVmStatus(
			prjId,
			containerId,
			vmActivity.get(prjId)?.lastActiveAt ?? null,
		);
		if (info.state === "stopped" || info.state === "paused") {
			info = await startK8sVm(prjId, containerId);
		}
		if (!info.accessUrl) {
			throw new Error(
				info.error ?? `Kubernetes sandbox ${containerId} is not ready yet`,
			);
		}
		await waitForSandboxReady(info.accessUrl);
		touchVmActivity(prjId, containerId);
		return info.accessUrl;
	}

	const docker = await getDocker();
	const container = docker.getContainer(containerId);
	let info = await container.inspect();
	let justStarted = false;
	if (!info.State.Running) {
		if (info.State.Paused) {
			await container.unpause();
		} else {
			await container.start();
		}
		justStarted = true;
		info = await container.inspect();
	}

	const mappedPort = extractMappedPort(info, 8080);
	if (!mappedPort) {
		throw new Error(`No mapped port 8080 found for container ${containerId}`);
	}

	const accessUrl = `http://${getSandboxPublicHost()}:${mappedPort}`;
	if (justStarted) {
		await waitForSandboxReady(accessUrl);
	}
	touchVmActivity(prjId, containerId);
	return accessUrl;
}

function mapDockerState(state: Docker.ContainerInspectInfo["State"]): VmState {
	if (state.Restarting) return "restarting";
	if (state.Paused) return "paused";
	if (state.Running) return "running";
	return "stopped";
}

function buildVmInfo(
	prjId: number,
	containerId: string,
	info: Docker.ContainerInspectInfo,
): VmLifecycleInfo {
	const state = mapDockerState(info.State);
	const mappedPort =
		state === "running" ? extractMappedPort(info, 8080) : undefined;
	const memBytes = info.HostConfig?.Memory ?? 0;
	return {
		state,
		containerId,
		accessUrl: mappedPort
			? `http://${getSandboxPublicHost()}:${mappedPort}`
			: null,
		startedAt:
			state === "running" && info.State.StartedAt ? info.State.StartedAt : null,
		lastActiveAt: vmActivity.get(prjId)?.lastActiveAt ?? null,
		image: info.Config?.Image ?? null,
		memoryLimitMb: memBytes > 0 ? Math.round(memBytes / (1024 * 1024)) : null,
		provider: "docker",
		nodeName: getSandboxPublicHost(),
	};
}

async function waitForSandboxReady(
	accessUrl: string,
	timeoutMs = SANDBOX_READY_TIMEOUT_MS,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	const base = accessUrl.replace(/\/+$/, "");
	while (Date.now() < deadline) {
		try {
			const [rootRes, codeRes] = await Promise.all([
				fetch(base, {
					method: "GET",
					signal: AbortSignal.timeout(2000),
				}),
				fetch(`${base}/code-server/`, {
					method: "GET",
					signal: AbortSignal.timeout(2000),
				}),
			]);
			if (rootRes.status < 500 && codeRes.status < 500) {
				return;
			}
		} catch {
			// Sandbox still booting
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
}

export async function getVmStatus(
	prjId: number,
	userId?: string,
): Promise<VmLifecycleInfo> {
	const containerId = await lookupAssociatedContainer(prjId, userId);
	if (!containerId) {
		throw new Error("Project not found or access denied");
	}

	if (isK8sContainerId(containerId)) {
		const vmInfo = await getK8sVmStatus(
			prjId,
			containerId,
			vmActivity.get(prjId)?.lastActiveAt ?? null,
		);
		if (vmInfo.state === "running") {
			touchVmActivity(prjId, containerId);
		}
		return vmInfo;
	}

	try {
		const docker = await getDocker();
		const info = await docker.getContainer(containerId).inspect();
		const vmInfo = buildVmInfo(prjId, containerId, info);
		if (vmInfo.state === "running") {
			touchVmActivity(prjId, containerId);
		}
		return vmInfo;
	} catch (err) {
		const code = (err as { statusCode?: number })?.statusCode;
		if (code === 404) {
			return {
				state: "missing",
				containerId,
				accessUrl: null,
				startedAt: null,
				lastActiveAt: vmActivity.get(prjId)?.lastActiveAt ?? null,
				image: null,
				memoryLimitMb: null,
				provider: "docker",
				error: "Sandbox container no longer exists in Docker.",
			};
		}
		return {
			state: "error",
			containerId,
			accessUrl: null,
			startedAt: null,
			lastActiveAt: vmActivity.get(prjId)?.lastActiveAt ?? null,
			image: null,
			memoryLimitMb: null,
			provider: "docker",
			error:
				err instanceof Error ? err.message : "Failed to inspect container.",
		};
	}
}

export async function startVm(
	prjId: number,
	userId?: string,
): Promise<VmLifecycleInfo> {
	const containerId = await lookupAssociatedContainer(prjId, userId);
	if (!containerId) {
		throw new Error("Project not found or access denied");
	}

	if (isK8sContainerId(containerId)) {
		const vmInfo = await startK8sVm(prjId, containerId);
		if (vmInfo.accessUrl) {
			await waitForSandboxReady(vmInfo.accessUrl);
		}
		touchVmActivity(prjId, containerId);
		return {
			...vmInfo,
			lastActiveAt: vmActivity.get(prjId)?.lastActiveAt ?? null,
		};
	}

	const docker = await getDocker();
	const container = docker.getContainer(containerId);
	let info = await container.inspect();
	if (info.State.Paused) {
		await container.unpause();
		info = await container.inspect();
	} else if (!info.State.Running) {
		await container.start();
		info = await container.inspect();
	}

	const vmInfo = buildVmInfo(prjId, containerId, info);
	if (vmInfo.accessUrl) {
		await waitForSandboxReady(vmInfo.accessUrl);
	}
	touchVmActivity(prjId, containerId);
	return {
		...vmInfo,
		lastActiveAt: vmActivity.get(prjId)?.lastActiveAt ?? null,
	};
}

export async function stopVm(
	prjId: number,
	userId?: string,
): Promise<VmLifecycleInfo> {
	const containerId = await lookupAssociatedContainer(prjId, userId);
	if (!containerId) {
		throw new Error("Project not found or access denied");
	}

	await evictMcpClient(prjId);
	vmActivity.delete(prjId);

	if (isK8sContainerId(containerId)) {
		return await stopK8sVm(prjId, containerId);
	}

	const docker = await getDocker();
	const container = docker.getContainer(containerId);
	let info = await container.inspect();
	if (info.State.Paused) {
		await container.unpause();
	}
	if (info.State.Running || info.State.Paused) {
		try {
			await container.stop({ t: 5 });
		} catch (stopErr) {
			const code = (stopErr as { statusCode?: number })?.statusCode;
			if (code !== 304 && code !== 404) {
				throw stopErr;
			}
		}
		info = await container.inspect();
	}

	return buildVmInfo(prjId, containerId, info);
}

export async function restartVm(
	prjId: number,
	userId?: string,
): Promise<VmLifecycleInfo> {
	const containerId = await lookupAssociatedContainer(prjId, userId);
	if (!containerId) {
		throw new Error("Project not found or access denied");
	}

	await evictMcpClient(prjId);

	if (isK8sContainerId(containerId)) {
		const vmInfo = await restartK8sVm(prjId, containerId);
		if (vmInfo.accessUrl) {
			await waitForSandboxReady(vmInfo.accessUrl);
		}
		touchVmActivity(prjId, containerId);
		return {
			...vmInfo,
			lastActiveAt: vmActivity.get(prjId)?.lastActiveAt ?? null,
		};
	}

	const docker = await getDocker();
	const container = docker.getContainer(containerId);
	await container.restart({ t: 5 });
	const info = await container.inspect();
	const vmInfo = buildVmInfo(prjId, containerId, info);
	if (vmInfo.accessUrl) {
		await waitForSandboxReady(vmInfo.accessUrl);
	}
	touchVmActivity(prjId, containerId);
	return {
		...vmInfo,
		lastActiveAt: vmActivity.get(prjId)?.lastActiveAt ?? null,
	};
}

export async function recreateVm(
	prjId: number,
	projectName: string,
	oldContainerId: string | null,
): Promise<{ info: VmLifecycleInfo; newContainerId: string }> {
	await evictMcpClient(prjId);
	vmActivity.delete(prjId);

	if (oldContainerId && isK8sContainerId(oldContainerId)) {
		const oldParsed = parseK8sContainerId(oldContainerId);
		// Preserve the PVC (and /home/gem files), reuse the same VM name so hostname & pub-* routes stay intact
		await deleteK8sVm(oldContainerId, { deletePvc: false });
		const created = await createK8sSandbox(projectName, prjId, {
			reuseName: oldParsed?.name,
		});
		const vmInfo = await getK8sVmStatus(prjId, created.id, Date.now());
		if (vmInfo.accessUrl) {
			await waitForSandboxReady(vmInfo.accessUrl);
		}
		touchVmActivity(prjId, created.id);
		return {
			info: {
				...vmInfo,
				lastActiveAt: vmActivity.get(prjId)?.lastActiveAt ?? null,
			},
			newContainerId: created.id,
		};
	}

	if (oldContainerId) {
		await stopAndRemoveContainer(oldContainerId, prjId);
	}

	const created = await createContainer(projectName, prjId);
	if (isK8sContainerId(created.id)) {
		const vmInfo = await getK8sVmStatus(prjId, created.id, Date.now());
		if (vmInfo.accessUrl) {
			await waitForSandboxReady(vmInfo.accessUrl);
		}
		touchVmActivity(prjId, created.id);
		return {
			info: {
				...vmInfo,
				lastActiveAt: vmActivity.get(prjId)?.lastActiveAt ?? null,
			},
			newContainerId: created.id,
		};
	}

	const docker = await getDocker();
	const inspectInfo = await docker.getContainer(created.id).inspect();
	const vmInfo = buildVmInfo(prjId, created.id, inspectInfo);
	if (vmInfo.accessUrl) {
		await waitForSandboxReady(vmInfo.accessUrl);
	}
	touchVmActivity(prjId, created.id);
	return {
		info: {
			...vmInfo,
			lastActiveAt: vmActivity.get(prjId)?.lastActiveAt ?? null,
		},
		newContainerId: created.id,
	};
}

export async function getContainersStateMap(
	containerIds: string[],
): Promise<Map<string, VmState>> {
	const result = new Map<string, VmState>();
	if (containerIds.length === 0) return result;

	const k8sIds = containerIds.filter((id) => isK8sContainerId(id));
	const dockerIds = containerIds.filter((id) => !isK8sContainerId(id));

	if (k8sIds.length > 0) {
		const k8sStates = await getK8sContainersStateMap(k8sIds);
		for (const [id, state] of k8sStates.entries()) {
			result.set(id, state);
		}
	}

	if (dockerIds.length > 0) {
		try {
			const docker = await getDocker();
			const containers = await docker.listContainers({ all: true });
			const byId = new Map<string, string>();
			for (const c of containers) {
				byId.set(c.Id, c.State);
			}
			for (const id of dockerIds) {
				const raw = byId.get(id);
				if (!raw) {
					result.set(id, "missing");
				} else if (raw === "running") {
					result.set(id, "running");
				} else if (raw === "paused") {
					result.set(id, "paused");
				} else if (raw === "restarting") {
					result.set(id, "restarting");
				} else {
					result.set(id, "stopped");
				}
			}
		} catch {
			for (const id of dockerIds) {
				result.set(id, "error");
			}
		}
	}
	return result;
}

export async function stopAndRemoveContainer(
	containerId: string,
	prjId?: number,
): Promise<void> {
	if (prjId !== undefined) {
		await evictMcpClient(prjId);
	}

	if (isK8sContainerId(containerId)) {
		await deleteK8sVm(containerId, { deletePvc: true });
		return;
	}

	const docker = await getDocker();
	const container = docker.getContainer(containerId);

	try {
		const info = await container.inspect();
		if (info.State.Running) {
			try {
				await container.stop();
			} catch (stopErr) {
				const code = (stopErr as { statusCode?: number })?.statusCode;
				if (code !== 304 && code !== 404) {
					throw stopErr;
				}
			}
		}
		await container.remove({ force: true });
	} catch (err) {
		const code = (err as { statusCode?: number })?.statusCode;
		if (code === 404) {
			return;
		}
		throw err;
	}
}

function sanitizeSubdomain(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 63);
}

export async function createContainer(
	projectName: string,
	uniqueId?: string | number,
): Promise<{ id: string }> {
	if (getSandboxProvider() === "kubernetes") {
		return await createK8sSandbox(projectName, uniqueId);
	}

	const docker = await getDocker();
	const rawSuffix = String(uniqueId ?? Date.now().toString(36));
	const suffix = sanitizeSubdomain(rawSuffix) || Date.now().toString(36);
	const baseMaxLen = Math.max(1, 63 - suffix.length - 1);
	const base = sanitizeSubdomain(projectName)
		.slice(0, baseMaxLen)
		.replace(/-+$/, "");
	const subdomain = base ? `${base}-${suffix}` : `prj-${suffix}`;
	const hostname = `${subdomain}.localhost`;
	const routerName = `project-${subdomain}`;

	const container = await docker.createContainer({
		Image: SANDBOX_IMAGE,
		HostConfig: {
			SecurityOpt: ["seccomp:unconfined"],
			Memory: 2 * 1024 * 1024 * 1024,
			PidsLimit: 512,
			PortBindings: { "8080/tcp": [{ HostPort: "0" }] },
			RestartPolicy: { Name: "unless-stopped" },
		},
		ExposedPorts: { "8080/tcp": {} },
		Labels: {
			"traefik.enable": "true",
			[`traefik.http.routers.${routerName}.rule`]: `Host(\`${hostname}\`)`,
			[`traefik.http.routers.${routerName}.entrypoints`]: "web",
			[`traefik.http.services.${routerName}.loadbalancer.server.port`]: "8080",
		},
	});

	// Ensure the shared traefik network exists, then connect BEFORE starting
	// so Traefik discovers the container on the right network immediately
	const networks = await docker.listNetworks();
	const hasNetwork = networks.some(
		(n) => n.Name === "traefik" || n.Name.endsWith("_traefik"),
	);
	if (!hasNetwork) {
		await docker.createNetwork({ Name: "traefik" });
	}
	const network = docker.getNetwork("traefik");
	await network.connect({ Container: container.id });

	// Start the container so services (noVNC, code-server, MCP) are running
	await container.start();

	return container;
}

function truncateToolOutput(text: string): string {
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
	timeoutMs = TOOL_CALL_TIMEOUT_MS,
): Promise<string> {
	const abortController = new AbortController();
	let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

	const timeoutPromise = new Promise<never>((_, reject) => {
		timeoutHandle = setTimeout(() => {
			abortController.abort();
			reject(new Error(`Tool "${name}" timed out after ${timeoutMs}ms`));
		}, timeoutMs);
	});

	try {
		const result = await Promise.race([
			client.callTool({ name, arguments: args }, undefined, {
				signal: abortController.signal,
				timeout: timeoutMs,
			}),
			timeoutPromise,
		]);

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
	}
}

// This indirectly also ensures starting the docker container for us
export const getMcp_n_Tool = createServerOnlyFn(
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
					const containerId = await lookupAssociatedContainer(prjId, userId);
					if (!containerId) {
						throw new Error("Container not found or access denied");
					}
				}
				cached.lastUsed = Date.now();
				return { client: cached.client, openai_tools: cached.openai_tools };
			}
		}

		const accessURL = await getContainerAcessURL(prjId, userId);
		const client = await mcpConnect(`${accessURL}/mcp`, String(prjId));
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
	},
);
