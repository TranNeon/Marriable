import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { VmLifecycleInfo, VmState } from "./mcp-client.server";

const K8S_ID_PREFIX = "k8s:";
const DEFAULT_KUBE_NAMESPACE = "marriable-sandboxes";
const DEFAULT_SANDBOX_IMAGE = "ghcr.io/agent-infra/sandbox:latest";
const DEFAULT_SANDBOX_SCHEME = "http";
const DEFAULT_SANDBOX_BASE_DOMAIN = "127.0.0.1.nip.io:18080";
const ROLLOUT_WAIT_TIMEOUT_MS = 90_000;
const IN_CLUSTER_SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";

function readInClusterFile(filename: string): string | undefined {
	try {
		const content = fs
			.readFileSync(`${IN_CLUSTER_SA_DIR}/${filename}`, "utf8")
			.trim();
		return content || undefined;
	} catch {
		return undefined;
	}
}

export function getKubeConfig() {
	const inClusterToken = readInClusterFile("token");
	const inClusterCa = readInClusterFile("ca.crt");
	const inClusterNs = readInClusterFile("namespace");
	const inClusterHost = process.env.KUBERNETES_SERVICE_HOST;
	const inClusterPort = process.env.KUBERNETES_SERVICE_PORT || "443";
	const isInCluster = Boolean(
		!process.env.KUBE_API_URL &&
			!process.env.KUBE_API_TOKEN &&
			inClusterToken &&
			inClusterHost,
	);

	const apiUrl = (
		process.env.KUBE_API_URL ||
		(isInCluster
			? `https://${inClusterHost}:${inClusterPort}`
			: "https://127.0.0.1:16443")
	).replace(/\/+$/, "");
	const token = process.env.KUBE_API_TOKEN?.trim() || inClusterToken || "";
	const caData = process.env.KUBE_API_CA_DATA?.trim()
		? Buffer.from(process.env.KUBE_API_CA_DATA.trim(), "base64").toString(
				"utf8",
			)
		: inClusterCa;
	const insecureTls = process.env.KUBE_API_INSECURE_TLS === "true";
	const namespace =
		process.env.KUBE_NAMESPACE ||
		(isInCluster ? inClusterNs : undefined) ||
		DEFAULT_KUBE_NAMESPACE;
	const image = process.env.SANDBOX_IMAGE || DEFAULT_SANDBOX_IMAGE;
	const preferredNode = process.env.KUBE_PREFERRED_NODE?.trim() || undefined;
	const persistentStorageEnabled =
		process.env.KUBE_PERSISTENT_STORAGE !== "false";
	const storageClass = process.env.KUBE_STORAGE_CLASS?.trim() || undefined;
	const workspaceStorageSize =
		process.env.KUBE_WORKSPACE_STORAGE_SIZE?.trim() || "5Gi";
	const sandboxScheme = (
		process.env.SANDBOX_SCHEME || DEFAULT_SANDBOX_SCHEME
	).replace(/:\/\/$/, "");
	const sandboxBaseDomain = (
		process.env.SANDBOX_BASE_DOMAIN || DEFAULT_SANDBOX_BASE_DOMAIN
	).replace(/^\/+|\/+$/g, "");

	return {
		apiUrl,
		token,
		caData,
		insecureTls,
		isInCluster,
		namespace,
		image,
		preferredNode,
		persistentStorageEnabled,
		storageClass,
		workspaceStorageSize,
		sandboxScheme,
		sandboxBaseDomain,
	};
}

export function pvcNameForVm(vmName: string): string {
	return `pvc-${vmName}`;
}

export function buildWorkspacePvcObject(
	namespace: string,
	vmName: string,
	storageSize: string,
	storageClass?: string,
) {
	return {
		apiVersion: "v1",
		kind: "PersistentVolumeClaim",
		metadata: {
			name: pvcNameForVm(vmName),
			namespace,
			labels: {
				"app.kubernetes.io/managed-by": "marriable",
				"marriable.dev/vm": vmName,
			},
		},
		spec: {
			accessModes: ["ReadWriteOnce"],
			resources: {
				requests: {
					storage: storageSize,
				},
			},
			...(storageClass ? { storageClassName: storageClass } : {}),
		},
	};
}

export function isK8sContainerId(id: string): boolean {
	return id.startsWith(K8S_ID_PREFIX);
}

export function encodeK8sContainerId(namespace: string, name: string): string {
	return `${K8S_ID_PREFIX}${namespace}:${name}`;
}

export function parseK8sContainerId(
	id: string,
): { namespace: string; name: string } | null {
	if (!id.startsWith(K8S_ID_PREFIX)) return null;
	const rest = id.slice(K8S_ID_PREFIX.length);
	const sep = rest.indexOf(":");
	if (sep === -1) {
		return { namespace: getKubeConfig().namespace, name: rest };
	}
	return {
		namespace: rest.slice(0, sep),
		name: rest.slice(sep + 1),
	};
}

export function buildSandboxAccessUrl(vmName: string): {
	hostname: string;
	accessUrl: string;
} {
	const { sandboxScheme, sandboxBaseDomain } = getKubeConfig();
	const hostname = `${vmName}.${sandboxBaseDomain}`;
	return {
		hostname,
		accessUrl: `${sandboxScheme}://${hostname}`,
	};
}

function sanitizeK8sName(input: string): string {
	return input
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 32);
}

class KubeApiError extends Error {
	constructor(
		public readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "KubeApiError";
	}
}

async function kubeRequest<T>(
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
	path: string,
	body?: unknown,
	contentType = "application/json",
	timeoutMs = 20_000,
): Promise<T> {
	const { apiUrl, token, caData, insecureTls } = getKubeConfig();
	if (!token) {
		throw new Error(
			"KUBE_API_TOKEN is not configured. Provide a Kubernetes ServiceAccount token in .env.",
		);
	}

	const url = new URL(`${apiUrl}${path}`);
	const isHttps = url.protocol === "https:";
	const payload = body !== undefined ? JSON.stringify(body) : undefined;

	const headers: Record<string, string> = {
		Authorization: `Bearer ${token}`,
		Accept: "application/json",
	};
	if (payload !== undefined) {
		headers["Content-Type"] = contentType;
		headers["Content-Length"] = String(Buffer.byteLength(payload));
	}

	return new Promise<T>((resolve, reject) => {
		const req = (isHttps ? https : http).request(
			url,
			{
				method,
				headers,
				timeout: timeoutMs,
				...(isHttps
					? {
							ca: caData,
							rejectUnauthorized: !insecureTls,
						}
					: {}),
			},
			(res) => {
				let raw = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					raw += chunk;
				});
				res.on("end", () => {
					const status = res.statusCode ?? 0;
					let parsed: unknown;
					try {
						parsed = raw ? JSON.parse(raw) : undefined;
					} catch {
						parsed = raw;
					}

					if (status >= 200 && status < 300) {
						resolve(parsed as T);
					} else {
						const msg =
							typeof parsed === "object" &&
							parsed !== null &&
							"message" in parsed
								? String((parsed as { message?: unknown }).message)
								: `Kubernetes API ${method} ${path} failed (${status})`;
						reject(new KubeApiError(status, msg));
					}
				});
			},
		);

		req.on("timeout", () => {
			req.destroy(
				new Error(
					`Kubernetes API ${method} ${path} timed out after ${timeoutMs}ms`,
				),
			);
		});
		req.on("error", reject);

		if (payload !== undefined) {
			req.write(payload);
		}
		req.end();
	});
}

interface K8sDeployment {
	metadata?: { name?: string; namespace?: string };
	spec?: {
		replicas?: number;
		template?: {
			spec?: {
				containers?: Array<{
					image?: string;
					resources?: { limits?: { memory?: string } };
				}>;
			};
		};
	};
	status?: {
		readyReplicas?: number;
		availableReplicas?: number;
		updatedReplicas?: number;
		replicas?: number;
	};
}

interface K8sPod {
	metadata?: { name?: string; labels?: Record<string, string> };
	spec?: { nodeName?: string };
	status?: {
		phase?: string;
		startTime?: string;
		podIP?: string;
		containerStatuses?: Array<{
			ready?: boolean;
			state?: {
				running?: { startedAt?: string };
				waiting?: { reason?: string; message?: string };
				terminated?: { reason?: string; message?: string };
			};
		}>;
	};
}

interface K8sPvc {
	metadata?: { name?: string; namespace?: string };
	spec?: {
		storageClassName?: string;
		resources?: { requests?: { storage?: string } };
	};
	status?: {
		phase?: string;
		capacity?: { storage?: string };
	};
}

function parseK8sMemoryMb(mem?: string): number | null {
	if (!mem) return null;
	if (mem.endsWith("Gi")) return Math.round(Number.parseFloat(mem) * 1024);
	if (mem.endsWith("Mi")) return Math.round(Number.parseFloat(mem));
	return null;
}

export function buildDeploymentObject(
	namespace: string,
	name: string,
	image: string,
	preferredNode?: string,
	pvcName?: string,
) {
	return {
		apiVersion: "apps/v1",
		kind: "Deployment",
		metadata: {
			name,
			namespace,
			labels: {
				"app.kubernetes.io/managed-by": "marriable",
				"marriable.dev/vm": name,
			},
		},
		spec: {
			replicas: 1,
			strategy: {
				// Required so ReadWriteOnce PVCs unmount cleanly before replacement pods attach
				type: "Recreate",
			},
			selector: {
				matchLabels: {
					"marriable.dev/vm": name,
				},
			},
			template: {
				metadata: {
					labels: {
						"app.kubernetes.io/managed-by": "marriable",
						"marriable.dev/vm": name,
					},
				},
				spec: {
					automountServiceAccountToken: false,
					restartPolicy: "Always",
					...(preferredNode
						? {
								affinity: {
									nodeAffinity: {
										preferredDuringSchedulingIgnoredDuringExecution: [
											{
												weight: 100,
												preference: {
													matchExpressions: [
														{
															key: "kubernetes.io/hostname",
															operator: "In",
															values: [preferredNode],
														},
													],
												},
											},
										],
									},
								},
							}
						: {}),
					...(pvcName
						? {
								volumes: [
									{
										name: "workspace",
										persistentVolumeClaim: {
											claimName: pvcName,
										},
									},
								],
							}
						: {}),
					containers: [
						{
							name: "sandbox",
							image,
							imagePullPolicy: "IfNotPresent",
							ports: [{ name: "http", containerPort: 8080 }],
							...(pvcName
								? {
										volumeMounts: [
											{
												name: "workspace",
												mountPath: "/home/gem",
											},
										],
									}
								: {}),
							securityContext: {
								seccompProfile: {
									type: "Unconfined",
								},
							},
							resources: {
								requests: { cpu: "250m", memory: "512Mi" },
								limits: { cpu: "1500m", memory: "2Gi" },
							},
							readinessProbe: {
								httpGet: {
									path: "/code-server/",
									port: 8080,
								},
								initialDelaySeconds: 5,
								periodSeconds: 3,
								timeoutSeconds: 3,
							},
						},
					],
				},
			},
		},
	};
}

function buildClusterIpServiceObject(namespace: string, name: string) {
	return {
		apiVersion: "v1",
		kind: "Service",
		metadata: {
			name,
			namespace,
			labels: {
				"app.kubernetes.io/managed-by": "marriable",
				"marriable.dev/vm": name,
			},
		},
		spec: {
			// Pure ClusterIP identity: routed via DNS/hostname through sandbox-gateway (no per-container ports!)
			type: "ClusterIP",
			selector: {
				"marriable.dev/vm": name,
			},
			ports: [
				{
					name: "http",
					port: 8080,
					targetPort: 8080,
				},
			],
		},
	};
}

async function waitForDeploymentReady(
	namespace: string,
	name: string,
	timeoutMs = ROLLOUT_WAIT_TIMEOUT_MS,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const deploy = await kubeRequest<K8sDeployment>(
				"GET",
				`/apis/apps/v1/namespaces/${namespace}/deployments/${name}`,
			);
			const desired = deploy.spec?.replicas ?? 1;
			if (
				desired > 0 &&
				(deploy.status?.readyReplicas ?? 0) >= desired &&
				(deploy.status?.updatedReplicas ?? 0) >= desired
			) {
				return;
			}
		} catch {
			// Keep polling until deadline
		}
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
}

export async function createK8sSandbox(
	projectName: string,
	uniqueId?: string | number,
	options?: { reuseName?: string },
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
		const suffix = sanitizeK8sName(String(uniqueId ?? Date.now().toString(36)));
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
			await kubeRequest(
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
		await kubeRequest(
			"POST",
			`/apis/apps/v1/namespaces/${namespace}/deployments`,
			deployment,
		);
		try {
			await kubeRequest(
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
			await kubeRequest(
				"DELETE",
				`/apis/apps/v1/namespaces/${namespace}/deployments/${name}`,
			).catch(() => {});
			await kubeRequest(
				"DELETE",
				`/api/v1/namespaces/${namespace}/services/${name}`,
			).catch(() => {});
			if (createdNewPvc && pvcName) {
				await kubeRequest(
					"DELETE",
					`/api/v1/namespaces/${namespace}/persistentvolumeclaims/${pvcName}`,
				).catch(() => {});
			}
		}
		throw err;
	}

	await waitForDeploymentReady(namespace, name, ROLLOUT_WAIT_TIMEOUT_MS);

	return { id: encodeK8sContainerId(namespace, name) };
}

async function fetchPvcStatus(
	namespace: string,
	vmName: string,
): Promise<{ storageSize: string | null; storageBound: boolean }> {
	try {
		const pvc = await kubeRequest<K8sPvc>(
			"GET",
			`/api/v1/namespaces/${namespace}/persistentvolumeclaims/${pvcNameForVm(vmName)}`,
		);
		const storageSize =
			pvc.status?.capacity?.storage ||
			pvc.spec?.resources?.requests?.storage ||
			null;
		return {
			storageSize,
			storageBound: pvc.status?.phase === "Bound",
		};
	} catch {
		return { storageSize: null, storageBound: false };
	}
}

export async function getK8sVmStatus(
	_prjId: number,
	encodedId: string,
	lastActiveAt: number | null,
): Promise<VmLifecycleInfo> {
	const parsed = parseK8sContainerId(encodedId);
	if (!parsed) {
		throw new Error(`Invalid Kubernetes VM ID: ${encodedId}`);
	}
	const { namespace, name } = parsed;
	const { hostname, accessUrl } = buildSandboxAccessUrl(name);

	try {
		const [deploy, pvcInfo] = await Promise.all([
			kubeRequest<K8sDeployment>(
				"GET",
				`/apis/apps/v1/namespaces/${namespace}/deployments/${name}`,
			),
			fetchPvcStatus(namespace, name),
		]);

		const containerSpec = deploy.spec?.template?.spec?.containers?.[0];
		const image = containerSpec?.image ?? null;
		const memoryLimitMb =
			parseK8sMemoryMb(containerSpec?.resources?.limits?.memory) ?? 2048;
		const desiredReplicas = deploy.spec?.replicas ?? 0;

		if (desiredReplicas === 0) {
			return {
				state: "stopped",
				containerId: encodedId,
				accessUrl: null,
				hostname,
				startedAt: null,
				lastActiveAt,
				image,
				memoryLimitMb,
				storageSize: pvcInfo.storageSize,
				storageBound: pvcInfo.storageBound,
				provider: "kubernetes",
				nodeName: null,
			};
		}

		const podList = await kubeRequest<{ items?: K8sPod[] }>(
			"GET",
			`/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(`marriable.dev/vm=${name}`)}`,
		);
		const pods = podList.items ?? [];
		const activePod =
			pods.find((p) => p.status?.phase === "Running") ?? pods[0];

		const cs = activePod?.status?.containerStatuses?.[0];
		const nodeName = activePod?.spec?.nodeName ?? null;

		if (
			cs?.state?.waiting?.reason === "CrashLoopBackOff" ||
			cs?.state?.waiting?.reason === "ImagePullBackOff" ||
			cs?.state?.waiting?.reason === "ErrImagePull" ||
			activePod?.status?.phase === "Failed"
		) {
			return {
				state: "error",
				containerId: encodedId,
				accessUrl: null,
				hostname,
				startedAt: null,
				lastActiveAt,
				image,
				memoryLimitMb,
				storageSize: pvcInfo.storageSize,
				storageBound: pvcInfo.storageBound,
				provider: "kubernetes",
				nodeName,
				error:
					cs?.state?.waiting?.message ??
					cs?.state?.waiting?.reason ??
					"Sandbox pod failed.",
			};
		}

		const isReady =
			activePod?.status?.phase === "Running" && Boolean(cs?.ready);
		if (!isReady) {
			return {
				state: "restarting",
				containerId: encodedId,
				accessUrl: null,
				hostname,
				startedAt: activePod?.status?.startTime ?? null,
				lastActiveAt,
				image,
				memoryLimitMb,
				storageSize: pvcInfo.storageSize,
				storageBound: pvcInfo.storageBound,
				provider: "kubernetes",
				nodeName,
				error: cs?.state?.waiting?.reason
					? `Pod status: ${cs.state.waiting.reason}`
					: "Sandbox pod is starting on the Kubernetes cluster...",
			};
		}

		return {
			state: "running",
			containerId: encodedId,
			accessUrl,
			hostname,
			startedAt:
				cs?.state?.running?.startedAt ?? activePod?.status?.startTime ?? null,
			lastActiveAt,
			image,
			memoryLimitMb,
			storageSize: pvcInfo.storageSize,
			storageBound: pvcInfo.storageBound,
			provider: "kubernetes",
			nodeName,
		};
	} catch (err) {
		if (err instanceof KubeApiError && err.status === 404) {
			const pvcInfo = await fetchPvcStatus(namespace, name);
			return {
				state: "missing",
				containerId: encodedId,
				accessUrl: null,
				hostname,
				startedAt: null,
				lastActiveAt,
				image: null,
				memoryLimitMb: null,
				storageSize: pvcInfo.storageSize,
				storageBound: pvcInfo.storageBound,
				provider: "kubernetes",
				nodeName: null,
				error: "Kubernetes sandbox deployment not found.",
			};
		}
		return {
			state: "error",
			containerId: encodedId,
			accessUrl: null,
			hostname,
			startedAt: null,
			lastActiveAt,
			image: null,
			memoryLimitMb: null,
			provider: "kubernetes",
			nodeName: null,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export async function startK8sVm(
	prjId: number,
	encodedId: string,
): Promise<VmLifecycleInfo> {
	const parsed = parseK8sContainerId(encodedId);
	if (!parsed) throw new Error(`Invalid Kubernetes VM ID: ${encodedId}`);
	const { namespace, name } = parsed;

	await kubeRequest(
		"PATCH",
		`/apis/apps/v1/namespaces/${namespace}/deployments/${name}/scale`,
		{ spec: { replicas: 1 } },
		"application/merge-patch+json",
	);
	await waitForDeploymentReady(namespace, name, ROLLOUT_WAIT_TIMEOUT_MS);

	return getK8sVmStatus(prjId, encodedId, Date.now());
}

export async function stopK8sVm(
	prjId: number,
	encodedId: string,
): Promise<VmLifecycleInfo> {
	const parsed = parseK8sContainerId(encodedId);
	if (!parsed) throw new Error(`Invalid Kubernetes VM ID: ${encodedId}`);
	const { namespace, name } = parsed;

	await kubeRequest(
		"PATCH",
		`/apis/apps/v1/namespaces/${namespace}/deployments/${name}/scale`,
		{ spec: { replicas: 0 } },
		"application/merge-patch+json",
	);

	return getK8sVmStatus(prjId, encodedId, null);
}

export async function restartK8sVm(
	prjId: number,
	encodedId: string,
): Promise<VmLifecycleInfo> {
	const parsed = parseK8sContainerId(encodedId);
	if (!parsed) throw new Error(`Invalid Kubernetes VM ID: ${encodedId}`);
	const { namespace, name } = parsed;

	await kubeRequest(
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
	await waitForDeploymentReady(namespace, name, ROLLOUT_WAIT_TIMEOUT_MS);

	return getK8sVmStatus(prjId, encodedId, Date.now());
}

export async function deleteK8sVm(
	encodedId: string,
	options?: { deletePvc?: boolean },
): Promise<void> {
	const parsed = parseK8sContainerId(encodedId);
	if (!parsed) return;
	const { namespace, name } = parsed;
	const deletePvc = options?.deletePvc ?? true;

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
			await kubeRequest("DELETE", path);
		} catch (err) {
			if (!(err instanceof KubeApiError && err.status === 404)) {
				throw err;
			}
		}
	}
}

export async function getK8sContainersStateMap(
	encodedIds: string[],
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
		try {
			const list = await kubeRequest<{ items?: K8sDeployment[] }>(
				"GET",
				`/apis/apps/v1/namespaces/${ns}/deployments?labelSelector=${encodeURIComponent("app.kubernetes.io/managed-by=marriable")}`,
			);
			const deploys = list.items ?? [];
			const byName = new Map<string, K8sDeployment>();
			for (const d of deploys) {
				if (d.metadata?.name) byName.set(d.metadata.name, d);
			}

			for (const entry of k8sEntries.filter((e) => e.parsed.namespace === ns)) {
				const d = byName.get(entry.parsed.name);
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
		} catch {
			for (const entry of k8sEntries.filter((e) => e.parsed.namespace === ns)) {
				result.set(entry.id, "error");
			}
		}
	}

	return result;
}

export interface PublishedK8sServiceInfo {
	serviceName: string;
	subdomain: string;
	hostname: string;
	targetPort: number;
	vmName: string;
	projectId: string;
}

interface K8sServiceObj {
	metadata?: {
		name?: string;
		namespace?: string;
		labels?: Record<string, string>;
	};
	spec?: {
		selector?: Record<string, string>;
		ports?: Array<{
			name?: string;
			port?: number;
			targetPort?: number | string;
		}>;
	};
}

export async function upsertPublishedK8sService(params: {
	namespace: string;
	subdomain: string;
	hostname: string;
	vmName: string;
	prjId: number;
	targetPort: number;
}): Promise<PublishedK8sServiceInfo> {
	const { namespace, subdomain, hostname, vmName, prjId, targetPort } = params;
	const serviceName = `pub-${subdomain}`;
	const projectIdStr = String(prjId);

	// Check if another project already owns this subdomain service
	let existing: K8sServiceObj | null = null;
	try {
		existing = await kubeRequest<K8sServiceObj>(
			"GET",
			`/api/v1/namespaces/${namespace}/services/${serviceName}`,
		);
	} catch (err) {
		if (!(err instanceof KubeApiError && err.status === 404)) {
			throw err;
		}
	}

	if (existing) {
		const ownerProject =
			existing.metadata?.labels?.["marriable.dev/project-id"];
		if (ownerProject && ownerProject !== projectIdStr) {
			throw new Error(
				`Subdomain "${hostname}" is already published by another project. Choose a different subdomain.`,
			);
		}
	}

	const svcBody = {
		apiVersion: "v1",
		kind: "Service",
		metadata: {
			name: serviceName,
			namespace,
			labels: {
				"app.kubernetes.io/managed-by": "marriable",
				"marriable.dev/published": "true",
				"marriable.dev/subdomain": subdomain,
				"marriable.dev/published-host": hostname,
				"marriable.dev/project-id": projectIdStr,
				"marriable.dev/vm": vmName,
			},
		},
		spec: {
			type: "ClusterIP",
			selector: {
				"marriable.dev/vm": vmName,
			},
			ports: [
				{
					name: "http",
					port: 80,
					targetPort,
				},
			],
		},
	};

	if (existing) {
		await kubeRequest(
			"PATCH",
			`/api/v1/namespaces/${namespace}/services/${serviceName}`,
			{
				metadata: { labels: svcBody.metadata.labels },
				spec: {
					selector: svcBody.spec.selector,
					ports: svcBody.spec.ports,
				},
			},
			"application/merge-patch+json",
		);
	} else {
		await kubeRequest(
			"POST",
			`/api/v1/namespaces/${namespace}/services`,
			svcBody,
		);
	}

	return {
		serviceName,
		subdomain,
		hostname,
		targetPort,
		vmName,
		projectId: projectIdStr,
	};
}

export async function deletePublishedK8sService(params: {
	namespace: string;
	subdomain: string;
	prjId: number;
}): Promise<boolean> {
	const { namespace, subdomain, prjId } = params;
	const serviceName = `pub-${subdomain}`;
	const projectIdStr = String(prjId);

	try {
		const existing = await kubeRequest<K8sServiceObj>(
			"GET",
			`/api/v1/namespaces/${namespace}/services/${serviceName}`,
		);
		const ownerProject =
			existing.metadata?.labels?.["marriable.dev/project-id"];
		if (ownerProject && ownerProject !== projectIdStr) {
			throw new Error(
				`Cannot unpublish "${subdomain}": owned by another project.`,
			);
		}
		await kubeRequest(
			"DELETE",
			`/api/v1/namespaces/${namespace}/services/${serviceName}`,
		);
		return true;
	} catch (err) {
		if (err instanceof KubeApiError && err.status === 404) {
			return false;
		}
		throw err;
	}
}

export async function listPublishedK8sServicesForProject(
	namespace: string,
	prjId: number,
): Promise<PublishedK8sServiceInfo[]> {
	const list = await kubeRequest<{ items?: K8sServiceObj[] }>(
		"GET",
		`/api/v1/namespaces/${namespace}/services?labelSelector=${encodeURIComponent(`marriable.dev/published=true,marriable.dev/project-id=${prjId}`)}`,
	);

	return (list.items ?? []).map((svc) => ({
		serviceName: svc.metadata?.name ?? "",
		subdomain: svc.metadata?.labels?.["marriable.dev/subdomain"] ?? "",
		hostname: svc.metadata?.labels?.["marriable.dev/published-host"] ?? "",
		targetPort: Number(svc.spec?.ports?.[0]?.targetPort ?? 8000),
		vmName: svc.metadata?.labels?.["marriable.dev/vm"] ?? "",
		projectId: svc.metadata?.labels?.["marriable.dev/project-id"] ?? "",
	}));
}

export interface K8sClusterHealth {
	ok: boolean;
	mode: "in-cluster" | "external";
	namespace: string;
	apiReachable: boolean;
	gatewayReady: boolean;
	message: string;
}

export async function checkK8sClusterHealth(): Promise<K8sClusterHealth> {
	const cfg = getKubeConfig();
	const mode = cfg.isInCluster ? "in-cluster" : "external";

	if (!cfg.token) {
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
		const gateway = await kubeRequest<K8sDeployment>(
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
