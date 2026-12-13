export const K8S_ID_PREFIX = "k8s:";

const DEFAULT_KUBE_NAMESPACE = "marriable-sandboxes";
const DEFAULT_SANDBOX_SCHEME = "http";
const DEFAULT_SANDBOX_BASE_DOMAIN = "127.0.0.1.nip.io:18080";

export function pvcNameForVm(vmName: string): string {
	return `pvc-${vmName}`;
}

export function isK8sContainerId(id: string): boolean {
	return id.startsWith(K8S_ID_PREFIX);
}

export function encodeK8sContainerId(namespace: string, name: string): string {
	return `${K8S_ID_PREFIX}${namespace}:${name}`;
}

export function parseK8sContainerId(
	id: string,
	defaultNamespace?: string,
): { namespace: string; name: string } | null {
	if (!id.startsWith(K8S_ID_PREFIX)) return null;
	const rest = id.slice(K8S_ID_PREFIX.length);
	const sep = rest.indexOf(":");
	if (sep === -1) {
		return {
			namespace:
				defaultNamespace ||
				process.env.KUBE_NAMESPACE ||
				DEFAULT_KUBE_NAMESPACE,
			name: rest,
		};
	}
	return {
		namespace: rest.slice(0, sep),
		name: rest.slice(sep + 1),
	};
}

export function buildSandboxAccessUrl(
	vmName: string,
	options?: { scheme?: string; baseDomain?: string },
): {
	hostname: string;
	accessUrl: string;
} {
	const sandboxScheme = (
		options?.scheme ||
		process.env.SANDBOX_SCHEME ||
		DEFAULT_SANDBOX_SCHEME
	).replace(/:\/\/$/, "");
	const sandboxBaseDomain = (
		options?.baseDomain ||
		process.env.SANDBOX_BASE_DOMAIN ||
		DEFAULT_SANDBOX_BASE_DOMAIN
	).replace(/^\/+|\/+$/g, "");
	const hostname = `${vmName}.${sandboxBaseDomain}`;
	return {
		hostname,
		accessUrl: `${sandboxScheme}://${hostname}`,
	};
}

export function sanitizeK8sName(input: string): string {
	return input
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 32);
}

export function parseK8sMemoryMb(mem?: string): number | null {
	if (!mem) return null;
	if (mem.endsWith("Gi")) return Math.round(Number.parseFloat(mem) * 1024);
	if (mem.endsWith("Mi")) return Math.round(Number.parseFloat(mem));
	return null;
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

export function buildClusterIpServiceObject(namespace: string, name: string) {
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
