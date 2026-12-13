import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#/index", () => ({
	db: {},
	pool: { query: vi.fn() },
}));

import {
	buildPublishAiTools,
	isPlatformTool,
	normalizeAndValidateSubdomain,
	PUBLISH_AI_TOOLS,
	publishSubdomainForProject,
	unpublishSubdomainForProject,
} from "#/lib/cloudflare-publish.server";
import type { KubeClient, KubeRequestMethod } from "#/lib/k8s/client.server";

interface RecordedKubeCall {
	method: KubeRequestMethod;
	path: string;
	body?: unknown;
}

interface RecordedFetchCall {
	method: string;
	url: string;
	body?: unknown;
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
		): Promise<T> {
			const call: RecordedKubeCall = { method, path, body };
			calls.push(call);
			return (await handler(call)) as T;
		},
	};
	return { client, calls };
}

function createFakeFetch(
	handler: (call: RecordedFetchCall) => { status?: number; json: unknown },
): { fetchImpl: typeof fetch; calls: RecordedFetchCall[] } {
	const calls: RecordedFetchCall[] = [];
	const fetchImpl = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const url = typeof input === "string" ? input : input.toString();
		const method = init?.method ?? "GET";
		const body =
			typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		const call: RecordedFetchCall = { method, url, body };
		calls.push(call);

		const res = handler(call);
		return new Response(JSON.stringify(res.json), {
			status: res.status ?? 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as typeof fetch;

	return { fetchImpl, calls };
}

const ENV_KEYS = [
	"CLOUDFLARE_API_TOKEN",
	"CLOUDFLARE_ZONE_ID",
	"CLOUDFLARE_TUNNEL_ID",
	"PUBLISH_BASE_DOMAIN",
] as const;

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
	for (const key of ENV_KEYS) {
		savedEnv.set(key, process.env[key]);
	}
	process.env.CLOUDFLARE_API_TOKEN = "cf-test-token";
	process.env.CLOUDFLARE_ZONE_ID = "zone-123";
	process.env.CLOUDFLARE_TUNNEL_ID = "tunnel-abc";
	process.env.PUBLISH_BASE_DOMAIN = "apps.example.com";
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		const prev = savedEnv.get(key);
		if (prev === undefined) delete process.env[key];
		else process.env[key] = prev;
	}
});

describe("normalizeAndValidateSubdomain", () => {
	it("strips a custom baseDomain suffix and normalizes casing", () => {
		expect(
			normalizeAndValidateSubdomain(
				"My-App.apps.example.com",
				"apps.example.com",
			),
		).toBe("my-app");
		expect(
			normalizeAndValidateSubdomain("pomodoro-1", "apps.example.com"),
		).toBe("pomodoro-1");
	});

	it("rejects reserved subdomains and invalid characters", () => {
		for (const reserved of ["mcp", "api", "marriable", "bookmington"]) {
			expect(() =>
				normalizeAndValidateSubdomain(reserved, "apps.example.com"),
			).toThrow("reserved");
		}
		expect(() =>
			normalizeAndValidateSubdomain("!!!", "apps.example.com"),
		).toThrow("Invalid");
	});
});

describe("buildPublishAiTools & platform tool helpers", () => {
	it("embeds custom baseDomain in tool descriptions with exact required params", () => {
		const tools = buildPublishAiTools("apps.example.com");
		const byName = new Map(
			tools.map((t) => [t.type === "function" ? t.function.name : "", t]),
		);

		const pub = byName.get("publish_subdomain");
		expect(pub?.type).toBe("function");
		if (pub?.type === "function") {
			expect(pub.function.description).toContain("apps.example.com");
			expect(pub.function.parameters?.required).toEqual(["subdomain", "port"]);
		}

		const unpub = byName.get("unpublish_subdomain");
		expect(unpub?.type).toBe("function");
		if (unpub?.type === "function") {
			expect(unpub.function.description).toContain("apps.example.com");
			expect(unpub.function.parameters?.required).toEqual(["subdomain"]);
		}
	});

	it("exposes PUBLISH_AI_TOOLS and identifies platform tool names", () => {
		expect(PUBLISH_AI_TOOLS).toHaveLength(2);
		expect(isPlatformTool("publish_subdomain")).toBe(true);
		expect(isPlatformTool("unpublish_subdomain")).toBe(true);
		expect(isPlatformTool("shell_exec")).toBe(false);
	});
});

describe("publishSubdomainForProject", () => {
	it("rejects reserved port 8080, out-of-range ports, and non-integer ports", async () => {
		const deps = {
			findContainerId: async () => "k8s:marriable-sandboxes:vm-demo-1",
		};

		await expect(
			publishSubdomainForProject(
				{ prjId: 10, userId: "u1", subdomain: "demo", port: 8080 },
				deps,
			),
		).rejects.toThrow("Port 8080 is reserved");

		for (const badPort of [0, 70000, 3000.5]) {
			await expect(
				publishSubdomainForProject(
					{ prjId: 10, userId: "u1", subdomain: "demo", port: badPort },
					deps,
				),
			).rejects.toThrow("Invalid port");
		}
	});

	it("rejects missing projects and non-Kubernetes Docker container IDs", async () => {
		await expect(
			publishSubdomainForProject(
				{ prjId: 10, userId: "u1", subdomain: "demo", port: 3000 },
				{ findContainerId: async () => null },
			),
		).rejects.toThrow("Project sandbox not found");

		await expect(
			publishSubdomainForProject(
				{ prjId: 10, userId: "u1", subdomain: "demo", port: 3000 },
				{ findContainerId: async () => "a1b2c3d4e5f6" },
			),
		).rejects.toThrow("only supported for Kubernetes sandboxes");
	});

	it("creates K8s pub-* Service and Cloudflare tunnel CNAME on happy path", async () => {
		const { client: kubeClient, calls: kubeCalls } = createFakeKubeClient(
			() => ({}),
		);
		const { fetchImpl, calls: cfCalls } = createFakeFetch((call) => {
			if (call.method === "GET") {
				return { json: { success: true, result: [] } };
			}
			return {
				json: {
					success: true,
					result: {
						id: "rec-1",
						type: "CNAME",
						name: "demo.apps.example.com",
						content: "tunnel-abc.cfargotunnel.com",
						proxied: true,
					},
				},
			};
		});

		const result = await publishSubdomainForProject(
			{ prjId: 10, userId: "u1", subdomain: "demo", port: 3000 },
			{
				kubeClient,
				fetchImpl,
				findContainerId: async () => "k8s:marriable-sandboxes:vm-demo-1",
			},
		);

		expect(result).toEqual({
			url: "https://demo.apps.example.com",
			hostname: "demo.apps.example.com",
			subdomain: "demo",
			port: 3000,
			serviceName: "pub-demo",
			status: "published",
		});

		expect(kubeCalls).toHaveLength(1);
		expect(kubeCalls[0].method).toBe("POST");
		expect(kubeCalls[0].path).toBe(
			"/api/v1/namespaces/marriable-sandboxes/services",
		);

		expect(cfCalls.map((c) => c.method)).toEqual(["GET", "POST"]);
		expect(cfCalls[1].body).toMatchObject({
			type: "CNAME",
			name: "demo.apps.example.com",
			content: "tunnel-abc.cfargotunnel.com",
			proxied: true,
		});
	});

	it("rolls back the K8s Service when Cloudflare returns HTTP 400", async () => {
		const { client: kubeClient, calls: kubeCalls } = createFakeKubeClient(
			(call) => {
				if (call.method === "GET") {
					return {
						metadata: {
							name: "pub-demo",
							labels: { "marriable.dev/project-id": "10" },
						},
					};
				}
				return {};
			},
		);
		const { fetchImpl } = createFakeFetch((call) => {
			if (call.method === "GET") {
				return { json: { success: true, result: [] } };
			}
			return {
				status: 400,
				json: {
					success: false,
					errors: [{ code: 81053, message: "DNS record error" }],
					result: null,
				},
			};
		});

		await expect(
			publishSubdomainForProject(
				{ prjId: 10, userId: "u1", subdomain: "demo", port: 3000 },
				{
					kubeClient,
					fetchImpl,
					findContainerId: async () => "k8s:marriable-sandboxes:vm-demo-1",
				},
			),
		).rejects.toThrow("Cloudflare API error");

		expect(kubeCalls.map((c) => `${c.method} ${c.path}`)).toContain(
			"DELETE /api/v1/namespaces/marriable-sandboxes/services/pub-demo",
		);
	});

	it("rolls back the K8s Service when Cloudflare DNS points to an external A record", async () => {
		const { client: kubeClient, calls: kubeCalls } = createFakeKubeClient(
			(call) => {
				if (call.method === "GET") {
					return {
						metadata: {
							name: "pub-demo",
							labels: { "marriable.dev/project-id": "10" },
						},
					};
				}
				return {};
			},
		);
		const { fetchImpl } = createFakeFetch(() => ({
			json: {
				success: true,
				result: [
					{
						id: "rec-ext",
						type: "A",
						name: "demo.apps.example.com",
						content: "203.0.113.10",
					},
				],
			},
		}));

		await expect(
			publishSubdomainForProject(
				{ prjId: 10, userId: "u1", subdomain: "demo", port: 3000 },
				{
					kubeClient,
					fetchImpl,
					findContainerId: async () => "k8s:marriable-sandboxes:vm-demo-1",
				},
			),
		).rejects.toThrow("already points to an external target");

		expect(kubeCalls.map((c) => `${c.method} ${c.path}`)).toContain(
			"DELETE /api/v1/namespaces/marriable-sandboxes/services/pub-demo",
		);
	});
});

describe("unpublishSubdomainForProject", () => {
	it("deletes both the K8s pub-* Service and the matching Cloudflare tunnel CNAME", async () => {
		const { client: kubeClient, calls: kubeCalls } = createFakeKubeClient(
			(call) => {
				if (call.method === "GET") {
					return {
						metadata: {
							name: "pub-demo",
							labels: { "marriable.dev/project-id": "10" },
						},
					};
				}
				return {};
			},
		);
		const { fetchImpl, calls: cfCalls } = createFakeFetch((call) => {
			if (call.method === "GET") {
				return {
					json: {
						success: true,
						result: [
							{
								id: "rec-1",
								type: "CNAME",
								name: "demo.apps.example.com",
								content: "tunnel-abc.cfargotunnel.com",
							},
						],
					},
				};
			}
			return { json: { success: true, result: { id: "rec-1" } } };
		});

		const result = await unpublishSubdomainForProject(
			{ prjId: 10, userId: "u1", subdomain: "demo" },
			{
				kubeClient,
				fetchImpl,
				findContainerId: async () => "k8s:marriable-sandboxes:vm-demo-1",
			},
		);

		expect(result).toEqual({
			hostname: "demo.apps.example.com",
			removed: true,
		});
		expect(kubeCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"GET /api/v1/namespaces/marriable-sandboxes/services/pub-demo",
			"DELETE /api/v1/namespaces/marriable-sandboxes/services/pub-demo",
		]);
		expect(cfCalls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
		expect(cfCalls[1].url).toContain("/zones/zone-123/dns_records/rec-1");
	});
});
