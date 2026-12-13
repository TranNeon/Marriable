import { isK8sContainerId, parseK8sContainerId } from "#/lib/k8s/manifests";
import {
	createK8sSandbox,
	deleteK8sVm,
	getK8sContainersStateMap,
	getK8sVmStatus,
	restartK8sVm,
	startK8sVm,
	stopK8sVm,
} from "#/lib/k8s/vm-lifecycle.server";
import { findContainerIdForProject } from "#/lib/repositories/project.repo";
import {
	createDockerContainer,
	getDockerAccessUrl,
	getDockerContainersStateMap,
	getDockerVmStatus,
	restartDockerVm,
	startDockerVm,
	stopAndRemoveDockerContainer,
	stopDockerContainerIfRunning,
	stopDockerVm,
} from "#/lib/sandbox/docker.server";
import type {
	SandboxProvider,
	VmLifecycleInfo,
	VmState,
} from "#/lib/types/sandbox";

const VM_SWEEP_INTERVAL_MS = 60 * 1000;
const SANDBOX_READY_TIMEOUT_MS = 20_000;

const vmActivity = new Map<
	number,
	{ containerId: string; lastActiveAt: number }
>();

const evictionHooks = new Set<(prjId: number) => Promise<void>>();
let idleReaperStarted = false;

export function getSandboxProvider(): SandboxProvider {
	const explicit = process.env.SANDBOX_PROVIDER?.toLowerCase();
	if (explicit === "kubernetes" || explicit === "k8s") return "kubernetes";
	if (explicit === "docker") return "docker";
	if (process.env.KUBE_API_URL || process.env.KUBE_NAMESPACE) {
		return "kubernetes";
	}
	return "docker";
}

export function registerVmEvictionHook(
	hook: (prjId: number) => Promise<void>,
): void {
	evictionHooks.add(hook);
}

async function notifyVmEviction(prjId: number): Promise<void> {
	for (const hook of evictionHooks) {
		await hook(prjId).catch(() => {});
	}
}

function ensureVmIdleReaperStarted(): void {
	if (idleReaperStarted) return;
	// Disabled by default (0): newly created VMs stay running indefinitely until explicitly stopped/deleted.
	// Set VM_IDLE_TIMEOUT_MS > 0 in env only if auto-stopping idle VMs is desired.
	const idleTimeoutMs = Number(process.env.VM_IDLE_TIMEOUT_MS ?? 0);
	if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;

	idleReaperStarted = true;
	const timer = setInterval(async () => {
		const now = Date.now();
		for (const [prjId, entry] of vmActivity.entries()) {
			if (now - entry.lastActiveAt < idleTimeoutMs) continue;
			vmActivity.delete(prjId);
			try {
				await notifyVmEviction(prjId);
				if (isK8sContainerId(entry.containerId)) {
					await stopK8sVm(prjId, entry.containerId);
					console.log(
						`[vm-lifecycle] Auto-stopped idle K8s VM for project ${prjId}`,
					);
				} else {
					const stopped = await stopDockerContainerIfRunning(entry.containerId);
					if (stopped) {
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

export function touchVmActivity(prjId: number, containerId?: string): void {
	const existing = vmActivity.get(prjId);
	const resolvedId = containerId ?? existing?.containerId;
	if (!resolvedId) return;
	vmActivity.set(prjId, {
		containerId: resolvedId,
		lastActiveAt: Date.now(),
	});
	ensureVmIdleReaperStarted();
}

export function getLastVmActivity(prjId: number): number | null {
	return vmActivity.get(prjId)?.lastActiveAt ?? null;
}

export async function waitForSandboxReady(
	accessUrl: string,
	timeoutMs = SANDBOX_READY_TIMEOUT_MS,
): Promise<boolean> {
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
				return true;
			}
		} catch {
			// Sandbox still booting
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	console.warn(
		`[sandbox] Sandbox at ${base} did not become ready within ${timeoutMs}ms`,
	);
	return false;
}

export async function createContainer(
	projectName: string,
	uniqueId?: string | number,
): Promise<{ id: string }> {
	if (getSandboxProvider() === "kubernetes") {
		return await createK8sSandbox(projectName, uniqueId);
	}
	return await createDockerContainer(projectName, uniqueId);
}

export async function getContainerAccessURL(
	prjId: number,
	userId?: string,
): Promise<string> {
	const containerId = await findContainerIdForProject(prjId, userId);
	if (!containerId) {
		throw new Error("Container not found or access denied");
	}

	if (isK8sContainerId(containerId)) {
		let info = await getK8sVmStatus(
			prjId,
			containerId,
			getLastVmActivity(prjId),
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

	const { accessUrl, justStarted } = await getDockerAccessUrl(containerId);
	if (justStarted) {
		await waitForSandboxReady(accessUrl);
	}
	touchVmActivity(prjId, containerId);
	return accessUrl;
}

export async function getVmStatus(
	prjId: number,
	userId?: string,
): Promise<VmLifecycleInfo> {
	const containerId = await findContainerIdForProject(prjId, userId);
	if (!containerId) {
		throw new Error("Project not found or access denied");
	}

	const lastActiveAt = getLastVmActivity(prjId);
	const vmInfo = isK8sContainerId(containerId)
		? await getK8sVmStatus(prjId, containerId, lastActiveAt)
		: await getDockerVmStatus(containerId, lastActiveAt);

	if (vmInfo.state === "running") {
		touchVmActivity(prjId, containerId);
	}
	return vmInfo;
}

export async function startVm(
	prjId: number,
	userId?: string,
): Promise<VmLifecycleInfo> {
	const containerId = await findContainerIdForProject(prjId, userId);
	if (!containerId) {
		throw new Error("Project not found or access denied");
	}

	const vmInfo = isK8sContainerId(containerId)
		? await startK8sVm(prjId, containerId)
		: await startDockerVm(containerId, getLastVmActivity(prjId));

	if (vmInfo.accessUrl) {
		await waitForSandboxReady(vmInfo.accessUrl);
	}
	touchVmActivity(prjId, containerId);
	return {
		...vmInfo,
		lastActiveAt: getLastVmActivity(prjId),
	};
}

export async function stopVm(
	prjId: number,
	userId?: string,
): Promise<VmLifecycleInfo> {
	const containerId = await findContainerIdForProject(prjId, userId);
	if (!containerId) {
		throw new Error("Project not found or access denied");
	}

	await notifyVmEviction(prjId);
	vmActivity.delete(prjId);

	if (isK8sContainerId(containerId)) {
		return await stopK8sVm(prjId, containerId);
	}
	return await stopDockerVm(containerId);
}

export async function restartVm(
	prjId: number,
	userId?: string,
): Promise<VmLifecycleInfo> {
	const containerId = await findContainerIdForProject(prjId, userId);
	if (!containerId) {
		throw new Error("Project not found or access denied");
	}

	await notifyVmEviction(prjId);

	const vmInfo = isK8sContainerId(containerId)
		? await restartK8sVm(prjId, containerId)
		: await restartDockerVm(containerId, getLastVmActivity(prjId));

	if (vmInfo.accessUrl) {
		await waitForSandboxReady(vmInfo.accessUrl);
	}
	touchVmActivity(prjId, containerId);
	return {
		...vmInfo,
		lastActiveAt: getLastVmActivity(prjId),
	};
}

export async function recreateVm(
	prjId: number,
	projectName: string,
	oldContainerId: string | null,
): Promise<{ info: VmLifecycleInfo; newContainerId: string }> {
	await notifyVmEviction(prjId);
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
				lastActiveAt: getLastVmActivity(prjId),
			},
			newContainerId: created.id,
		};
	}

	if (oldContainerId) {
		await stopAndRemoveContainer(oldContainerId, prjId);
	}

	const created = await createContainer(projectName, prjId);
	const vmInfo = isK8sContainerId(created.id)
		? await getK8sVmStatus(prjId, created.id, Date.now())
		: await getDockerVmStatus(created.id, Date.now());

	if (vmInfo.accessUrl) {
		await waitForSandboxReady(vmInfo.accessUrl);
	}
	touchVmActivity(prjId, created.id);
	return {
		info: {
			...vmInfo,
			lastActiveAt: getLastVmActivity(prjId),
		},
		newContainerId: created.id,
	};
}

export async function stopAndRemoveContainer(
	containerId: string,
	prjId?: number,
): Promise<void> {
	if (prjId !== undefined) {
		await notifyVmEviction(prjId);
		vmActivity.delete(prjId);
	}

	if (isK8sContainerId(containerId)) {
		await deleteK8sVm(containerId, { deletePvc: true });
		return;
	}

	await stopAndRemoveDockerContainer(containerId);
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
		const dockerStates = await getDockerContainersStateMap(dockerIds);
		for (const [id, state] of dockerStates.entries()) {
			result.set(id, state);
		}
	}

	return result;
}
