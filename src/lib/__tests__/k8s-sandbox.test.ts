import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type K8sDeployment,
	type K8sPod,
	KubeApiError,
	type KubeClient,
	type KubeRequestMethod,
} from "#/lib/k8s/client.server";
import { upsertPublishedK8sService } from "#/lib/k8s/publish-service.server";
import {
	deriveK8sStatesFromDeployments,
	deriveK8sVmStatus,
} from "#/lib/k8s/state";
import {
	checkK8sClusterHealth,
	createK8sSandbox,
	deleteK8sVm,
} from "#/lib/k8s/vm-lifecycle.server";

interface RecordedKubeCall {
	method: KubeRequestMethod;
	path: string;
	body?: unknown;
	contentType?: string;
}

function createFakeKubeClient(
	handler: (call: RecordedKubeCall) => unknown | Promise<unknown>,
): { client: KubeClient; calls: RecordedKubeCall[] } {
	const calls: RecordedKubeCall[] = [];
	const client: KubeClient = {
		async request<T>(
			method: KubeRequestMethod,
			path: string,
			body?: unknown,
			contentType?: string,
		): Promise<T> {
			const call: RecordedKubeCall = { method, path, body, contentType };
			calls.push(call);
			return (await handler(call)) as T;
		},
	};
	return { client, calls };
}

const ENV_KEYS = [
	"KUBE_NAMESPACE",
	"KUBE_PERSISTENT_STORAGE",
	"KUBE_WORKSPACE_STORAGE_SIZE",
	"KUBE_STORAGE_CLASS",
	"KUBE_PREFERRED_NODE",
	"KUBE_API_TOKEN",
	"KUBE_API_URL",
	"SANDBOX_IMAGE",
] as const;

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
	for (const key of ENV_KEYS) {
		savedEnv.set(key, process.env[key]);
	}
	process.env.KUBE_NAMESPACE = "test-sandboxes";
	process.env.KUBE_PERSISTENT_STORAGE = "true";
	process.env.KUBE_WORKSPACE_STORAGE_SIZE = "5Gi";
	delete process.env.KUBE_STORAGE_CLASS;
	delete process.env.KUBE_PREFERRED_NODE;
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		const prev = savedEnv.get(key);
		if (prev === undefined) delete process.env[key];
		else process.env[key] = prev;
	}
});

describe("deriveK8sVmStatus", () => {
	const baseDeploy: K8sDeployment = {
		metadata: { name: "vm-demo-1", namespace: "test-sandboxes" },
		spec: {
			replicas: 1,
			template: {
				spec: {
					containers: [
						{
							image: "ghcr.io/agent-infra/sandbox:latest",
							resources: { limits: { memory: "2Gi" } },
						},
					],
				},
			},
		},
	};

	const baseInput = {
		encodedId: "k8s:test-sandboxes:vm-demo-1",
		hostname: "vm-demo-1.sandboxes.example.com",
		accessUrl: "https://vm-demo-1.sandboxes.example.com",
		lastActiveAt: 1_700_000_000_000,
		pvc: { storageSize: "5Gi", storageBound: true },
	};

	it("returns running info with accessUrl, startedAt, storage, and nodeName when pod is ready", () => {
		const pod: K8sPod = {
			spec: { nodeName: "worker-a" },
			status: {
				phase: "Running",
				startTime: "2026-01-01T00:00:00Z",
				containerStatuses: [
					{
						ready: true,
						state: {
							running: { startedAt: "2026-01-01T00:00:10Z" },
						},
					},
				],
			},
		};

		const info = deriveK8sVmStatus({
			...baseInput,
			deploy: baseDeploy,
			pods: [pod],
		});

		expect(info).toMatchObject({
			state: "running",
			containerId: "k8s:test-sandboxes:vm-demo-1",
			accessUrl: "https://vm-demo-1.sandboxes.example.com",
			startedAt: "2026-01-01T00:00:10Z",
			storageSize: "5Gi",
			storageBound: true,
			nodeName: "worker-a",
			memoryLimitMb: 2048,
			provider: "kubernetes",
		});
	});

	it("returns stopped with null accessUrl when replicas is 0", () => {
		const stoppedDeploy: K8sDeployment = {
			...baseDeploy,
			spec: { ...baseDeploy.spec, replicas: 0 },
		};

		const info = deriveK8sVmStatus({
			...baseInput,
			deploy: stoppedDeploy,
			pods: [],
		});

		expect(info.state).toBe("stopped");
		expect(info.accessUrl).toBeNull();
		expect(info.storageSize).toBe("5Gi");
		expect(info.storageBound).toBe(true);
	});

	it("returns restarting with waiting reason when pod is not ready", () => {
		const startingPod: K8sPod = {
			spec: { nodeName: "worker-b" },
			status: {
				phase: "Pending",
				startTime: "2026-01-01T00:01:00Z",
				containerStatuses: [
					{
						ready: false,
						state: {
							waiting: { reason: "ContainerCreating" },
						},
					},
				],
			},
		};

		const info = deriveK8sVmStatus({
			...baseInput,
			deploy: baseDeploy,
			pods: [startingPod],
		});

		expect(info.state).toBe("restarting");
		expect(info.accessUrl).toBeNull();
		expect(info.error).toBe("Pod status: ContainerCreating");
		expect(info.nodeName).toBe("worker-b");
	});

	it("returns error state with detail for CrashLoopBackOff, ImagePullBackOff, and Failed pods", () => {
		const crashPod: K8sPod = {
			spec: { nodeName: "worker-a" },
			status: {
				phase: "Running",
				containerStatuses: [
					{
						ready: false,
						state: {
							waiting: {
								reason: "CrashLoopBackOff",
								message: "back-off 40s restarting failed container",
							},
						},
					},
				],
			},
		};
		const crashInfo = deriveK8sVmStatus({
			...baseInput,
			deploy: baseDeploy,
			pods: [crashPod],
		});
		expect(crashInfo.state).toBe("error");
		expect(crashInfo.error).toBe("back-off 40s restarting failed container");

		const imagePullPod: K8sPod = {
			status: {
				phase: "Pending",
				containerStatuses: [
					{
						ready: false,
						state: {
							waiting: { reason: "ImagePullBackOff" },
						},
					},
				],
			},
		};
		const imagePullInfo = deriveK8sVmStatus({
			...baseInput,
			deploy: baseDeploy,
			pods: [imagePullPod],
		});
		expect(imagePullInfo.state).toBe("error");
		expect(imagePullInfo.error).toBe("ImagePullBackOff");

		const failedPod: K8sPod = {
			status: { phase: "Failed" },
		};
		const failedInfo = deriveK8sVmStatus({
			...baseInput,
			deploy: baseDeploy,
			pods: [failedPod],
		});
		expect(failedInfo.state).toBe("error");
		expect(failedInfo.error).toBe("Sandbox pod failed.");
	});
});

describe("deriveK8sStatesFromDeployments", () => {
	it("maps missing, stopped, running, and restarting deployments accurately", () => {
		const entries = [
			{ id: "k8s:ns:vm-missing", name: "vm-missing" },
			{ id: "k8s:ns:vm-stopped", name: "vm-stopped" },
			{ id: "k8s:ns:vm-running", name: "vm-running" },
			{ id: "k8s:ns:vm-restarting", name: "vm-restarting" },
		];
		const deployments: K8sDeployment[] = [
			{
				metadata: { name: "vm-stopped" },
				spec: { replicas: 0 },
				status: { readyReplicas: 0 },
			},
			{
				metadata: { name: "vm-running" },
				spec: { replicas: 1 },
				status: { readyReplicas: 1 },
			},
			{
				metadata: { name: "vm-restarting" },
				spec: { replicas: 1 },
				status: { readyReplicas: 0 },
			},
		];

		const stateMap = deriveK8sStatesFromDeployments(entries, deployments);
		expect(stateMap.get("k8s:ns:vm-missing")).toBe("missing");
		expect(stateMap.get("k8s:ns:vm-stopped")).toBe("stopped");
		expect(stateMap.get("k8s:ns:vm-running")).toBe("running");
		expect(stateMap.get("k8s:ns:vm-restarting")).toBe("restarting");
	});
});

describe("createK8sSandbox", () => {
	it("creates PVC, Deployment, and ClusterIP Service and returns encoded k8s ID", async () => {
		const { client, calls } = createFakeKubeClient((call) => {
			if (call.method === "GET" && call.path.includes("/deployments/")) {
				return {
					spec: { replicas: 1 },
					status: { readyReplicas: 1, updatedReplicas: 1 },
				} satisfies K8sDeployment;
			}
			return {};
		});

		const result = await createK8sSandbox("My App", 42, undefined, client);
		expect(result).toEqual({ id: "k8s:test-sandboxes:vm-my-app-42" });

		const postPaths = calls
			.filter((c) => c.method === "POST")
			.map((c) => c.path);
		expect(postPaths).toEqual([
			"/api/v1/namespaces/test-sandboxes/persistentvolumeclaims",
			"/apis/apps/v1/namespaces/test-sandboxes/deployments",
			"/api/v1/namespaces/test-sandboxes/services",
		]);
	});

	it("returns immediately without polling deployment readiness when waitForReady is false", async () => {
		const { client, calls } = createFakeKubeClient(() => ({}));

		const result = await createK8sSandbox(
			"Fast Boot",
			7,
			{ waitForReady: false },
			client,
		);
		expect(result).toEqual({ id: "k8s:test-sandboxes:vm-fast-boot-7" });
		expect(calls.some((c) => c.method === "GET")).toBe(false);
		expect(calls.filter((c) => c.method === "POST")).toHaveLength(3);
	});

	it("generates distinct random hex suffixes when uniqueId is omitted", async () => {
		const { client } = createFakeKubeClient(() => ({}));

		const first = await createK8sSandbox(
			"Same Name",
			undefined,
			{ waitForReady: false },
			client,
		);
		const second = await createK8sSandbox(
			"Same Name",
			undefined,
			{ waitForReady: false },
			client,
		);
		expect(first.id).toMatch(/^k8s:test-sandboxes:vm-same-name-[0-9a-f]{8}$/);
		expect(second.id).toMatch(/^k8s:test-sandboxes:vm-same-name-[0-9a-f]{8}$/);
		expect(first.id).not.toBe(second.id);
	});

	it("rolls back both newly created Deployment and PVC when Service POST fails with 500", async () => {
		const { client, calls } = createFakeKubeClient((call) => {
			if (
				call.method === "POST" &&
				call.path === "/api/v1/namespaces/test-sandboxes/services"
			) {
				throw new KubeApiError(500, "Internal Server Error");
			}
			return {};
		});

		await expect(
			createK8sSandbox("Fail App", 7, undefined, client),
		).rejects.toThrow("Internal Server Error");

		const deletePaths = calls
			.filter((c) => c.method === "DELETE")
			.map((c) => c.path);
		expect(deletePaths).toContain(
			"/apis/apps/v1/namespaces/test-sandboxes/deployments/vm-fail-app-7",
		);
		expect(deletePaths).toContain(
			"/api/v1/namespaces/test-sandboxes/persistentvolumeclaims/pvc-vm-fail-app-7",
		);
	});

	it("tolerates 409 on existing PVC and Service during rebuild without deleting the PVC", async () => {
		const { client, calls } = createFakeKubeClient((call) => {
			if (
				call.method === "POST" &&
				(call.path.endsWith("/persistentvolumeclaims") ||
					call.path.endsWith("/services"))
			) {
				throw new KubeApiError(409, "AlreadyExists");
			}
			if (call.method === "GET" && call.path.includes("/deployments/")) {
				return {
					spec: { replicas: 1 },
					status: { readyReplicas: 1, updatedReplicas: 1 },
				} satisfies K8sDeployment;
			}
			return {};
		});

		const result = await createK8sSandbox(
			"Rebuild App",
			undefined,
			{ reuseName: "vm-existing-1" },
			client,
		);
		expect(result).toEqual({ id: "k8s:test-sandboxes:vm-existing-1" });
		expect(calls.some((c) => c.method === "DELETE")).toBe(false);
	});
});

describe("deleteK8sVm", () => {
	it("deletes Deployment, Service, and PVC by default while ignoring 404s", async () => {
		const { client, calls } = createFakeKubeClient((call) => {
			if (call.path.includes("/services/")) {
				throw new KubeApiError(404, "Not Found");
			}
			return {};
		});

		await deleteK8sVm("k8s:test-sandboxes:vm-demo-1", undefined, client);

		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"DELETE /apis/apps/v1/namespaces/test-sandboxes/deployments/vm-demo-1",
			"DELETE /api/v1/namespaces/test-sandboxes/services/vm-demo-1",
			"DELETE /api/v1/namespaces/test-sandboxes/persistentvolumeclaims/pvc-vm-demo-1",
		]);
	});

	it("preserves PVC when deletePvc is false", async () => {
		const { client, calls } = createFakeKubeClient(() => ({}));

		await deleteK8sVm(
			"k8s:test-sandboxes:vm-demo-1",
			{ deletePvc: false },
			client,
		);

		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"DELETE /apis/apps/v1/namespaces/test-sandboxes/deployments/vm-demo-1",
			"DELETE /api/v1/namespaces/test-sandboxes/services/vm-demo-1",
		]);
	});
});

describe("upsertPublishedK8sService", () => {
	const baseParams = {
		namespace: "test-sandboxes",
		subdomain: "demo",
		hostname: "demo.apps.example.com",
		vmName: "vm-demo-1",
		prjId: 42,
		targetPort: 3000,
	};

	it("performs a single atomic POST without any prior GET on happy path", async () => {
		const { client, calls } = createFakeKubeClient(() => ({}));

		const info = await upsertPublishedK8sService(baseParams, client);

		expect(info).toEqual({
			serviceName: "pub-demo",
			subdomain: "demo",
			hostname: "demo.apps.example.com",
			targetPort: 3000,
			vmName: "vm-demo-1",
			projectId: "42",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0].method).toBe("POST");
		expect(calls[0].path).toBe("/api/v1/namespaces/test-sandboxes/services");
	});

	it("fetches existing service and PATCHes it on 409 Conflict owned by the same project", async () => {
		const { client, calls } = createFakeKubeClient((call) => {
			if (call.method === "POST") {
				throw new KubeApiError(409, "AlreadyExists");
			}
			if (call.method === "GET") {
				return {
					metadata: {
						name: "pub-demo",
						labels: { "marriable.dev/project-id": "42" },
					},
				};
			}
			return {};
		});

		await upsertPublishedK8sService(
			{ ...baseParams, targetPort: 5173 },
			client,
		);

		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"POST /api/v1/namespaces/test-sandboxes/services",
			"GET /api/v1/namespaces/test-sandboxes/services/pub-demo",
			"PATCH /api/v1/namespaces/test-sandboxes/services/pub-demo",
		]);
		expect(calls[2].contentType).toBe("application/merge-patch+json");
	});

	it("throws without calling PATCH on 409 Conflict owned by another project", async () => {
		const { client, calls } = createFakeKubeClient((call) => {
			if (call.method === "POST") {
				throw new KubeApiError(409, "AlreadyExists");
			}
			if (call.method === "GET") {
				return {
					metadata: {
						name: "pub-demo",
						labels: { "marriable.dev/project-id": "99" },
					},
				};
			}
			return {};
		});

		await expect(upsertPublishedK8sService(baseParams, client)).rejects.toThrow(
			"already published by another project",
		);
		expect(calls.some((c) => c.method === "PATCH")).toBe(false);
	});
});

describe("checkK8sClusterHealth", () => {
	it("returns ok and gatewayReady when sandbox-gateway has ready replicas", async () => {
		const { client } = createFakeKubeClient(
			() =>
				({
					status: { readyReplicas: 1 },
				}) satisfies K8sDeployment,
		);

		const health = await checkK8sClusterHealth(client);
		expect(health).toMatchObject({
			ok: true,
			apiReachable: true,
			gatewayReady: true,
			namespace: "test-sandboxes",
		});
	});

	it("returns apiReachable true and mentions pnpm k8s:bootstrap on 404", async () => {
		const { client } = createFakeKubeClient(() => {
			throw new KubeApiError(404, "Not Found");
		});

		const health = await checkK8sClusterHealth(client);
		expect(health).toMatchObject({
			ok: false,
			apiReachable: true,
			gatewayReady: false,
		});
		expect(health.message).toContain("pnpm k8s:bootstrap");
	});

	it("reports actionable error when KUBE_API_TOKEN is missing outside cluster", async () => {
		delete process.env.KUBE_API_TOKEN;
		process.env.KUBE_API_URL = "https://127.0.0.1:16443";

		const health = await checkK8sClusterHealth();
		expect(health.ok).toBe(false);
		expect(health.apiReachable).toBe(false);
		expect(health.gatewayReady).toBe(false);
		expect(health.message).toContain("pnpm k8s:bootstrap");
	});
});
