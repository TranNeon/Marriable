import crypto from "node:crypto";
import type Docker from "dockerode";
import type { VmLifecycleInfo, VmState } from "#/lib/types/sandbox";

const SANDBOX_IMAGE =
	process.env.SANDBOX_IMAGE || "ghcr.io/agent-infra/sandbox:latest";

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

export function getSandboxPublicHost(): string {
	return process.env.SANDBOX_PUBLIC_HOST?.trim() || "localhost";
}

export function extractMappedPort(
	info: Docker.ContainerInspectInfo,
	targetPort: number,
): number | undefined {
	const bindings = info.NetworkSettings?.Ports?.[`${targetPort}/tcp`];
	if (bindings && bindings.length > 0) {
		return Number.parseInt(bindings[0].HostPort, 10);
	}
	return undefined;
}

export function mapDockerState(
	state: Docker.ContainerInspectInfo["State"],
): VmState {
	if (state.Restarting) return "restarting";
	if (state.Paused) return "paused";
	if (state.Running) return "running";
	return "stopped";
}

export function buildDockerVmInfo(
	containerId: string,
	info: Docker.ContainerInspectInfo,
	lastActiveAt: number | null,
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
		lastActiveAt,
		image: info.Config?.Image ?? null,
		memoryLimitMb: memBytes > 0 ? Math.round(memBytes / (1024 * 1024)) : null,
		provider: "docker",
		nodeName: getSandboxPublicHost(),
	};
}

function sanitizeSubdomain(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 63);
}

export async function createDockerContainer(
	projectName: string,
	uniqueId?: string | number,
): Promise<{ id: string }> {
	const docker = await getDocker();
	const rawSuffix = String(uniqueId ?? crypto.randomBytes(4).toString("hex"));
	const suffix =
		sanitizeSubdomain(rawSuffix) || crypto.randomBytes(4).toString("hex");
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

export async function getDockerVmStatus(
	containerId: string,
	lastActiveAt: number | null,
): Promise<VmLifecycleInfo> {
	try {
		const docker = await getDocker();
		const info = await docker.getContainer(containerId).inspect();
		return buildDockerVmInfo(containerId, info, lastActiveAt);
	} catch (err) {
		const code = (err as { statusCode?: number })?.statusCode;
		if (code === 404) {
			return {
				state: "missing",
				containerId,
				accessUrl: null,
				startedAt: null,
				lastActiveAt,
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
			lastActiveAt,
			image: null,
			memoryLimitMb: null,
			provider: "docker",
			error:
				err instanceof Error ? err.message : "Failed to inspect container.",
		};
	}
}

export async function startDockerVm(
	containerId: string,
	lastActiveAt: number | null,
): Promise<VmLifecycleInfo> {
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
	return buildDockerVmInfo(containerId, info, lastActiveAt);
}

export async function stopDockerVm(
	containerId: string,
): Promise<VmLifecycleInfo> {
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
	return buildDockerVmInfo(containerId, info, null);
}

export async function stopDockerContainerIfRunning(
	containerId: string,
): Promise<boolean> {
	const docker = await getDocker();
	const container = docker.getContainer(containerId);
	const info = await container.inspect();
	if (!info.State.Running) return false;
	await container.stop({ t: 5 });
	return true;
}

export async function restartDockerVm(
	containerId: string,
	lastActiveAt: number | null,
): Promise<VmLifecycleInfo> {
	const docker = await getDocker();
	const container = docker.getContainer(containerId);
	await container.restart({ t: 5 });
	const info = await container.inspect();
	return buildDockerVmInfo(containerId, info, lastActiveAt);
}

export async function stopAndRemoveDockerContainer(
	containerId: string,
): Promise<void> {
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

export async function getDockerContainersStateMap(
	dockerIds: string[],
): Promise<Map<string, VmState>> {
	const result = new Map<string, VmState>();
	if (dockerIds.length === 0) return result;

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

	return result;
}

export async function getDockerAccessUrl(
	containerId: string,
): Promise<{ accessUrl: string; justStarted: boolean }> {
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

	return {
		accessUrl: `http://${getSandboxPublicHost()}:${mappedPort}`,
		justStarted,
	};
}
