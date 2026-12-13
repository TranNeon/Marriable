export type SandboxProvider = "kubernetes" | "docker";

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
	accessToken?: string | null;
	authRequired?: boolean;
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

export interface PublishedK8sServiceInfo {
	serviceName: string;
	subdomain: string;
	hostname: string;
	targetPort: number;
	vmName: string;
	projectId: string;
}

export interface K8sClusterHealth {
	ok: boolean;
	mode: "in-cluster" | "external";
	namespace: string;
	apiReachable: boolean;
	gatewayReady: boolean;
	message: string;
}
