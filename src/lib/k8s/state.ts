import type { K8sDeployment, K8sPod } from "#/lib/k8s/client.server";
import { parseK8sMemoryMb } from "#/lib/k8s/manifests";
import type { VmLifecycleInfo, VmState } from "#/lib/types/sandbox";

export function baseVmInfo(
	overrides: Partial<VmLifecycleInfo> & {
		state: VmState;
		containerId: string;
		hostname: string;
		lastActiveAt: number | null;
	},
): VmLifecycleInfo {
	return {
		accessUrl: null,
		startedAt: null,
		image: null,
		memoryLimitMb: null,
		provider: "kubernetes",
		nodeName: null,
		...overrides,
	};
}

export function deriveK8sVmStatus(input: {
	encodedId: string;
	hostname: string;
	accessUrl: string;
	lastActiveAt: number | null;
	deploy: K8sDeployment;
	pods: K8sPod[];
	pvc: { storageSize: string | null; storageBound: boolean };
}): VmLifecycleInfo {
	const { encodedId, hostname, accessUrl, lastActiveAt, deploy, pods, pvc } =
		input;
	const containerSpec = deploy.spec?.template?.spec?.containers?.[0];
	const image = containerSpec?.image ?? null;
	const memoryLimitMb =
		parseK8sMemoryMb(containerSpec?.resources?.limits?.memory) ?? 2048;
	const desiredReplicas = deploy.spec?.replicas ?? 0;

	if (desiredReplicas === 0) {
		return baseVmInfo({
			state: "stopped",
			containerId: encodedId,
			hostname,
			lastActiveAt,
			image,
			memoryLimitMb,
			storageSize: pvc.storageSize,
			storageBound: pvc.storageBound,
		});
	}

	const activePod = pods.find((p) => p.status?.phase === "Running") ?? pods[0];
	const cs = activePod?.status?.containerStatuses?.[0];
	const nodeName = activePod?.spec?.nodeName ?? null;

	if (
		cs?.state?.waiting?.reason === "CrashLoopBackOff" ||
		cs?.state?.waiting?.reason === "ImagePullBackOff" ||
		cs?.state?.waiting?.reason === "ErrImagePull" ||
		activePod?.status?.phase === "Failed"
	) {
		return baseVmInfo({
			state: "error",
			containerId: encodedId,
			hostname,
			lastActiveAt,
			image,
			memoryLimitMb,
			storageSize: pvc.storageSize,
			storageBound: pvc.storageBound,
			nodeName,
			error:
				cs?.state?.waiting?.message ??
				cs?.state?.waiting?.reason ??
				"Sandbox pod failed.",
		});
	}

	const isReady = activePod?.status?.phase === "Running" && Boolean(cs?.ready);
	if (!isReady) {
		return baseVmInfo({
			state: "restarting",
			containerId: encodedId,
			hostname,
			lastActiveAt,
			startedAt: activePod?.status?.startTime ?? null,
			image,
			memoryLimitMb,
			storageSize: pvc.storageSize,
			storageBound: pvc.storageBound,
			nodeName,
			error: cs?.state?.waiting?.reason
				? `Pod status: ${cs.state.waiting.reason}`
				: "Sandbox pod is starting on the Kubernetes cluster...",
		});
	}

	return baseVmInfo({
		state: "running",
		containerId: encodedId,
		accessUrl,
		hostname,
		startedAt:
			cs?.state?.running?.startedAt ?? activePod?.status?.startTime ?? null,
		lastActiveAt,
		image,
		memoryLimitMb,
		storageSize: pvc.storageSize,
		storageBound: pvc.storageBound,
		nodeName,
	});
}

export function deriveK8sStatesFromDeployments(
	entries: Array<{ id: string; name: string }>,
	deployments: K8sDeployment[],
): Map<string, VmState> {
	const result = new Map<string, VmState>();
	const byName = new Map<string, K8sDeployment>();
	for (const d of deployments) {
		if (d.metadata?.name) byName.set(d.metadata.name, d);
	}

	for (const entry of entries) {
		const d = byName.get(entry.name);
		if (!d) {
			result.set(entry.id, "missing");
		} else if ((d.spec?.replicas ?? 0) === 0) {
			result.set(entry.id, "stopped");
		} else if ((d.status?.readyReplicas ?? 0) > 0) {
			result.set(entry.id, "running");
		} else {
			result.set(entry.id, "restarting");
		}
	}

	return result;
}
