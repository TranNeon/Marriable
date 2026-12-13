import fs from "node:fs";
import http from "node:http";
import https from "node:https";

const DEFAULT_KUBE_NAMESPACE = "marriable-sandboxes";
const DEFAULT_SANDBOX_IMAGE = "ghcr.io/agent-infra/sandbox:latest";
const DEFAULT_SANDBOX_SCHEME = "http";
const DEFAULT_SANDBOX_BASE_DOMAIN = "127.0.0.1.nip.io:18080";
const IN_CLUSTER_SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
const IN_CLUSTER_SA_CACHE_TTL_MS = 60_000;
const MAX_HTTPS_AGENTS = 8;

const sharedHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 20 });
const httpsAgentCache = new Map<string, https.Agent>();

interface InClusterSaCache {
	token: string | undefined;
	ca: string | undefined;
	namespace: string | undefined;
	expiresAt: number;
}

let inClusterSaCache: InClusterSaCache | null = null;

export function clearKubeConfigCache(): void {
	inClusterSaCache = null;
}

export type KubeRequestMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface KubeClient {
	request<T>(
		method: KubeRequestMethod,
		path: string,
		body?: unknown,
		contentType?: string,
		timeoutMs?: number,
	): Promise<T>;
}

export interface K8sDeployment {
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
		conditions?: Array<{
			type?: string;
			status?: string;
			reason?: string;
			message?: string;
		}>;
	};
}

export interface K8sPod {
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

export interface K8sPvc {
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

export interface K8sServiceObj {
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

export class KubeApiError extends Error {
	constructor(
		public readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "KubeApiError";
	}
}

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

function readInClusterSaFiles(): {
	token: string | undefined;
	ca: string | undefined;
	namespace: string | undefined;
} {
	const now = Date.now();
	if (inClusterSaCache && now < inClusterSaCache.expiresAt) {
		return inClusterSaCache;
	}
	inClusterSaCache = {
		token: readInClusterFile("token"),
		ca: readInClusterFile("ca.crt"),
		namespace: readInClusterFile("namespace"),
		expiresAt: now + IN_CLUSTER_SA_CACHE_TTL_MS,
	};
	return inClusterSaCache;
}

function getHttpsAgent(
	caData: string | undefined,
	insecureTls: boolean,
): https.Agent {
	const key = `${insecureTls}:${caData ?? ""}`;
	const existing = httpsAgentCache.get(key);
	if (existing) {
		return existing;
	}
	if (httpsAgentCache.size >= MAX_HTTPS_AGENTS) {
		const oldestKey = httpsAgentCache.keys().next().value;
		if (oldestKey !== undefined) {
			const oldest = httpsAgentCache.get(oldestKey);
			httpsAgentCache.delete(oldestKey);
			oldest?.destroy();
		}
	}
	const agent = new https.Agent({
		keepAlive: true,
		maxSockets: 20,
		ca: caData,
		rejectUnauthorized: !insecureTls,
	});
	httpsAgentCache.set(key, agent);
	return agent;
}

export function getKubeConfig() {
	const {
		token: inClusterToken,
		ca: inClusterCa,
		namespace: inClusterNs,
	} = readInClusterSaFiles();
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

async function kubeRequest<T>(
	method: KubeRequestMethod,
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

	const agent = isHttps ? getHttpsAgent(caData, insecureTls) : sharedHttpAgent;

	return new Promise<T>((resolve, reject) => {
		const req = (isHttps ? https : http).request(
			url,
			{
				method,
				headers,
				timeout: timeoutMs,
				agent,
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

export function createKubeClient(): KubeClient {
	return {
		request: kubeRequest,
	};
}

export const defaultKubeClient: KubeClient = createKubeClient();
