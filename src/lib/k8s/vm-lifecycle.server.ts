import crypto from "node:crypto";
import {
	defaultKubeClient,
	getKubeConfig,
	type K8sDeployment,
	type K8sPod,
	type K8sPvc,
	KubeApiError,
	type KubeClient,
} from "#/lib/k8s/client.server";
import {
	buildClusterIpServiceObject,
	buildDeploymentObject,
	buildSandboxAccessUrl,
	buildWorkspacePvcObject,
	encodeK8sContainerId,
	parseK8sContainerId,
	pvcNameForVm,
	sanitizeK8sName,
} from "#/lib/k8s/manifests";
import {
	baseVmInfo,
	deriveK8sStatesFromDeployments,
	deriveK8sVmStatus,
} from "#/lib/k8s/state";
import type {
	K8sClusterHealth,
	VmLifecycleInfo,
	VmState,
} from "#/lib/types/sandbox";

const ROLLOUT_WAIT_TIMEOUT_MS = 90_000;
const POLL_INITIAL_DELAY_MS = 500;
const POLL_STEP_MS = 500;
const POLL_MAX_DELAY_MS = 2_000;
const PVC_STATUS_CACHE_TTL_MS = 5 * 60 * 1000;

interface PvcStatusCacheEntry {
	storageSize: string | null;
	storageBound: boolean;
	expiresAt: number;
}

const pvcStatusCache = new Map<string, PvcStatusCacheEntry>();

export function clearPvcStatusCache(): void {
	pvcStatusCache.clear();
}

async function waitForDeploymentReady(
	namespace: string,
	name: string,
	timeoutMs = ROLLOUT_WAIT_TIMEOUT_MS,
	client: KubeClient = defaultKubeClient,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	let delayMs = POLL_INITIAL_DELAY_MS;

	while (Date.now() < deadline) {
		try {
			const deploy = await client.request<K8sDeployment>(
				"GET",
				`/apis/apps/v1/namespaces/${namespace}/deployments/${name}`,
			);
			const desired = deploy.spec?.replicas ?? 1;
			if (
				desired > 0 &&
				(deploy.status?.readyReplicas ?? 0) >= desired &&
				(deploy.status?.updatedReplicas ?? 0) >= desired
			) {
				return true;
			}
			const failedCondition = deploy.status?.conditions?.find(
				(cond) =>
					(cond.type === "Progressing" &&
						cond.status === "False" &&
						cond.reason === "ProgressDeadlineExceeded") ||
					(cond.type === "ReplicaFailure" && cond.status === "True"),
			);
			if (failedCondition) {
				console.warn(
					`[k8s] Deployment "${namespace}/${name}" rollout failed (${failedCondition.reason ?? failedCondition.type}): ${failedCondition.message ?? "no details"}`,
				);
				return false;
			}
		} catch (err) {
			if (
				err instanceof KubeApiError &&
				(err.status === 404 || err.status === 401 || err.status === 403)
			) {
				console.warn(
					`[k8s] Aborting rollout wait for "${namespace}/${name}" after HTTP ${err.status}: ${err.message}`,
				);
				return false;
			}
			// Keep polling on transient errors until deadline
		}
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) {
			break;
		}
		await new Promise((resolve) =>
			setTimeout(resolve, Math.min(delayMs, remainingMs)),
		);
		delayMs = Math.min(delayMs + POLL_STEP_MS, POLL_MAX_DELAY_MS);
	}
	console.warn(
		`[k8s] Deployment "${namespace}/${name}" did not become ready within ${timeoutMs}ms`,
	);
	return false;
}

async function fetchPvcStatus(
	namespace: string,
	vmName: string,
	client: KubeClient = defaultKubeClient,
): Promise<{ storageSize: string | null; storageBound: boolean }> {
	const useCache = client === defaultKubeClient;
	const cacheKey = `${namespace}/${vmName}`;
	if (useCache) {
		const cached = pvcStatusCache.get(cacheKey);
		if (cached) {
			if (Date.now() < cached.expiresAt) {
				return {
					storageSize: cached.storageSize,
					storageBound: cached.storageBound,
				};
			}
			pvcStatusCache.delete(cacheKey);
		}
	}

	try {
		const pvc = await client.request<K8sPvc>(
			"GET",
			`/api/v1/namespaces/${namespace}/persistentvolumeclaims/${pvcNameForVm(vmName)}`,
		);
		const storageSize =
			pvc.status?.capacity?.storage ||
			pvc.spec?.resources?.requests?.storage ||
			null;
		const storageBound = pvc.status?.phase === "Bound";
		if (useCache && storageBound) {
			pvcStatusCache.set(cacheKey, {
				storageSize,
				storageBound,
				expiresAt: Date.now() + PVC_STATUS_CACHE_TTL_MS,
			});
		}
		return {
			storageSize,
			storageBound,
		};
	} catch {
		return { storageSize: null, storageBound: false };
	}
}

export async function createK8sSandbox(
	projectName: string,
	uniqueId?: string | number,
	options?: { reuseName?: string; waitForReady?: boolean },
	client: KubeClient = defaultKubeClient,
): Promise<{ id: string }> {
	const {
		namespace,
		image,
		preferredNode,
		persistentStorageEnabled,
		storageClass,
		workspaceStorageSize,
	} = getKubeConfig();

	let name: string;
	if (options?.reuseName) {
		name = options.reuseName;
	} else {
		const suffix = sanitizeK8sName(
			String(uniqueId ?? crypto.randomBytes(4).toString("hex")),
		);
		const base = sanitizeK8sName(projectName) || "sandbox";
		name = `vm-${base}-${suffix}`.slice(0, 52).replace(/-+$/, "");
	}

	const pvcName = persistentStorageEnabled ? pvcNameForVm(name) : undefined;
	let createdNewPvc = false;

	if (pvcName) {
		const pvcObj = buildWorkspacePvcObject(
			namespace,
			name,
			workspaceStorageSize,
			storageClass,
		);
		try {
			await client.request(
				"POST",
				`/api/v1/namespaces/${namespace}/persistentvolumeclaims`,
				pvcObj,
			);
			createdNewPvc = true;
		} catch (err) {
			// Reuse existing PVC when rebuilding a VM (409 AlreadyExists)
			if (!(err instanceof KubeApiError && err.status === 409)) {
				throw err;
			}
		}
	}

	const deployment = buildDeploymentObject(
		namespace,
		name,
		image,
		preferredNode,
		pvcName,
	);
	const service = buildClusterIpServiceObject(namespace, name);

	try {
		await client.request(
			"POST",
			`/apis/apps/v1/namespaces/${namespace}/deployments`,
			deployment,
		);
		try {
			await client.request(
				"POST",
				`/api/v1/namespaces/${namespace}/services`,
				service,
			);
		} catch (svcErr) {
			if (!(svcErr instanceof KubeApiError && svcErr.status === 409)) {
				throw svcErr;
			}
		}
	} catch (err) {
		if (!options?.reuseName) {
			await client
				.request(
					"DELETE",
					`/apis/apps/v1/namespaces/${namespace}/deployments/${name}`,
				)
				.catch(() => {});
			await client
				.request("DELETE", `/api/v1/namespaces/${namespace}/services/${name}`)
				.catch(() => {});
			if (createdNewPvc && pvcName) {
				await client
					.request(
						"DELETE",
						`/api/v1/namespaces/${namespace}/persistentvolumeclaims/${pvcName}`,
					)
					.catch(() => {});
			}
		}
		throw err;
	}

	if (options?.waitForReady !== false) {
		await waitForDeploymentReady(
			namespace,
			name,
			ROLLOUT_WAIT_TIMEOUT_MS,
			client,
		);
	}

	return { id: encodeK8sContainerId(namespace, name) };
}

export async function getK8sVmStatus(
	_prjId: number,
	encodedId: string,
	lastActiveAt: number | null,
	client: KubeClient = defaultKubeClient,
): Promise<VmLifecycleInfo> {
	const parsed = parseK8sContainerId(encodedId);
	if (!parsed) {
		throw new Error(`Invalid Kubernetes VM ID: ${encodedId}`);
	}
	const { namespace, name } = parsed;
	const { hostname, accessUrl } = buildSandboxAccessUrl(name);

	try {
		const [deploy, pvcInfo] = await Promise.all([
			client.request<K8sDeployment>(
				"GET",
				`/apis/apps/v1/namespaces/${namespace}/deployments/${name}`,
			),
			fetchPvcStatus(namespace, name, client),
		]);

		const desiredReplicas = deploy.spec?.replicas ?? 0;
		const pods =
			desiredReplicas === 0
				? []
				: ((
						await client.request<{ items?: K8sPod[] }>(
							"GET",
							`/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(`marriable.dev/vm=${name}`)}`,
						)
					).items ?? []);

		return deriveK8sVmStatus({
			encodedId,
			hostname,
			accessUrl,
			lastActiveAt,
			deploy,
			pods,
			pvc: pvcInfo,
		});
	} catch (err) {
		if (err instanceof KubeApiError && err.status === 404) {
			const pvcInfo = await fetchPvcStatus(namespace, name, client);
			return baseVmInfo({
				state: "missing",
				containerId: encodedId,
				hostname,
				lastActiveAt,
				storageSize: pvcInfo.storageSize,
				storageBound: pvcInfo.storageBound,
				error: "Kubernetes sandbox deployment not found.",
			});
		}
		return baseVmInfo({
			state: "error",
			containerId: encodedId,
			hostname,
			lastActiveAt,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

export async function startK8sVm(
	prjId: number,
	encodedId: string,
	client: KubeClient = defaultKubeClient,
): Promise<VmLifecycleInfo> {
	const parsed = parseK8sContainerId(encodedId);
	if (!parsed) throw new Error(`Invalid Kubernetes VM ID: ${encodedId}`);
	const { namespace, name } = parsed;

	await client.request(
		"PATCH",
		`/apis/apps/v1/namespaces/${namespace}/deployments/${name}/scale`,
		{ spec: { replicas: 1 } },
		"application/merge-patch+json",
	);
	await waitForDeploymentReady(
		namespace,
		name,
		ROLLOUT_WAIT_TIMEOUT_MS,
		client,
	);

	return getK8sVmStatus(prjId, encodedId, Date.now(), client);
}

export async function stopK8sVm(
	prjId: number,
	encodedId: string,
	client: KubeClient = defaultKubeClient,
): Promise<VmLifecycleInfo> {
	const parsed = parseK8sContainerId(encodedId);
	if (!parsed) throw new Error(`Invalid Kubernetes VM ID: ${encodedId}`);
	const { namespace, name } = parsed;

	await client.request(
		"PATCH",
		`/apis/apps/v1/namespaces/${namespace}/deployments/${name}/scale`,
		{ spec: { replicas: 0 } },
		"application/merge-patch+json",
	);

	return getK8sVmStatus(prjId, encodedId, null, client);
}

export async function restartK8sVm(
	prjId: number,
	encodedId: string,
	client: KubeClient = defaultKubeClient,
): Promise<VmLifecycleInfo> {
	const parsed = parseK8sContainerId(encodedId);
	if (!parsed) throw new Error(`Invalid Kubernetes VM ID: ${encodedId}`);
	const { namespace, name } = parsed;

	await client.request(
		"PATCH",
		`/apis/apps/v1/namespaces/${namespace}/deployments/${name}`,
		{
			spec: {
				template: {
					metadata: {
						annotations: {
							"marriable.dev/restartedAt": new Date().toISOString(),
						},
					},
				},
			},
		},
		"application/strategic-merge-patch+json",
	);
	await waitForDeploymentReady(
		namespace,
		name,
		ROLLOUT_WAIT_TIMEOUT_MS,
		client,
	);

	return getK8sVmStatus(prjId, encodedId, Date.now(), client);
}

export async function deleteK8sVm(
	encodedId: string,
	options?: { deletePvc?: boolean },
	client: KubeClient = defaultKubeClient,
): Promise<void> {
	const parsed = parseK8sContainerId(encodedId);
	if (!parsed) return;
	const { namespace, name } = parsed;
	const deletePvc = options?.deletePvc ?? true;
	pvcStatusCache.delete(`${namespace}/${name}`);

	const paths = [
		`/apis/apps/v1/namespaces/${namespace}/deployments/${name}`,
		`/api/v1/namespaces/${namespace}/services/${name}`,
	];
	if (deletePvc) {
		paths.push(
			`/api/v1/namespaces/${namespace}/persistentvolumeclaims/${pvcNameForVm(name)}`,
		);
	}

	for (const path of paths) {
		try {
			await client.request("DELETE", path);
		} catch (err) {
			if (!(err instanceof KubeApiError && err.status === 404)) {
				throw err;
			}
		}
	}
}

export async function getK8sContainersStateMap(
	encodedIds: string[],
	client: KubeClient = defaultKubeClient,
): Promise<Map<string, VmState>> {
	const result = new Map<string, VmState>();
	const k8sEntries = encodedIds
		.map((id) => ({ id, parsed: parseK8sContainerId(id) }))
		.filter(
			(e): e is { id: string; parsed: { namespace: string; name: string } } =>
				Boolean(e.parsed),
		);

	if (k8sEntries.length === 0) return result;

	const namespaces = [...new Set(k8sEntries.map((e) => e.parsed.namespace))];

	for (const ns of namespaces) {
		const nsEntries = k8sEntries
			.filter((e) => e.parsed.namespace === ns)
			.map((e) => ({ id: e.id, name: e.parsed.name }));
		try {
			const list = await client.request<{ items?: K8sDeployment[] }>(
				"GET",
				`/apis/apps/v1/namespaces/${ns}/deployments?labelSelector=${encodeURIComponent("app.kubernetes.io/managed-by=marriable")}`,
			);
			const derived = deriveK8sStatesFromDeployments(
				nsEntries,
				list.items ?? [],
			);
			for (const [id, state] of derived.entries()) {
				result.set(id, state);
			}
		} catch {
			for (const entry of nsEntries) {
				result.set(entry.id, "error");
			}
		}
	}

	return result;
}

export async function checkK8sClusterHealth(
	client: KubeClient = defaultKubeClient,
): Promise<K8sClusterHealth> {
	const cfg = getKubeConfig();
	const mode = cfg.isInCluster ? "in-cluster" : "external";

	if (client === defaultKubeClient && !cfg.token) {
		return {
			ok: false,
			mode,
			namespace: cfg.namespace,
			apiReachable: false,
			gatewayReady: false,
			message:
				"Missing KUBE_API_TOKEN (and not running inside a Kubernetes pod). Run 'pnpm k8s:bootstrap' to initialize the cluster and mint a scoped token.",
		};
	}

	try {
		const gateway = await client.request<K8sDeployment>(
			"GET",
			`/apis/apps/v1/namespaces/${cfg.namespace}/deployments/sandbox-gateway`,
			undefined,
			"application/json",
			8_000,
		);
		const ready = (gateway.status?.readyReplicas ?? 0) > 0;
		return {
			ok: ready,
			mode,
			namespace: cfg.namespace,
			apiReachable: true,
			gatewayReady: ready,
			message: ready
				? `Connected (${mode}); sandbox-gateway is ready in ${cfg.namespace}.`
				: `Connected (${mode}), but sandbox-gateway has 0 ready replicas in ${cfg.namespace}.`,
		};
	} catch (err) {
		if (err instanceof KubeApiError && err.status === 404) {
			return {
				ok: false,
				mode,
				namespace: cfg.namespace,
				apiReachable: true,
				gatewayReady: false,
				message: `Kubernetes API reachable, but sandbox-gateway is not installed in "${cfg.namespace}". Run 'pnpm k8s:bootstrap' to initialize the cluster.`,
			};
		}
		return {
			ok: false,
			mode,
			namespace: cfg.namespace,
			apiReachable: false,
			gatewayReady: false,
			message:
				err instanceof Error
					? err.message
					: "Failed to reach Kubernetes API server.",
		};
	}
}
