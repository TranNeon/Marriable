import { describe, expect, it, vi } from "vitest";

vi.mock("#/index", () => ({
	db: {},
	pool: { query: vi.fn() },
}));

import {
	isPlatformTool,
	normalizeAndValidateSubdomain,
} from "#/lib/cloudflare-publish.server";
import {
	buildDeploymentObject,
	buildSandboxAccessUrl,
	buildWorkspacePvcObject,
	encodeK8sContainerId,
	isK8sContainerId,
	parseK8sContainerId,
	pvcNameForVm,
} from "#/lib/k8s-sandbox.server";
import {
	evictMcpClient,
	getContainersStateMap,
	getSandboxProvider,
	touchVmActivity,
} from "#/lib/mcp-client.server";

describe("VM Lifecycle & MCP Helpers", () => {
	it("returns an empty map when given no container IDs", async () => {
		const map = await getContainersStateMap([]);
		expect(map.size).toBe(0);
	});

	it("evictMcpClient is a safe no-op for unknown project IDs", async () => {
		await expect(evictMcpClient(999_999)).resolves.toBeUndefined();
	});

	it("touchVmActivity tracks project activity without throwing", () => {
		expect(() => touchVmActivity(42, "abc123def456")).not.toThrow();
		expect(() => touchVmActivity(42)).not.toThrow();
	});

	it("encodes and parses Kubernetes sandbox VM IDs cleanly", () => {
		const encoded = encodeK8sContainerId("marriable-sandboxes", "vm-demo-123");
		expect(encoded).toBe("k8s:marriable-sandboxes:vm-demo-123");
		expect(isK8sContainerId(encoded)).toBe(true);
		expect(isK8sContainerId("a1b2c3d4e5f6")).toBe(false);
		expect(parseK8sContainerId(encoded)).toEqual({
			namespace: "marriable-sandboxes",
			name: "vm-demo-123",
		});
		expect(parseK8sContainerId("a1b2c3d4e5f6")).toBeNull();
	});

	it("builds DNS-based sandbox URLs without per-container ports", () => {
		const prevScheme = process.env.SANDBOX_SCHEME;
		const prevDomain = process.env.SANDBOX_BASE_DOMAIN;
		process.env.SANDBOX_SCHEME = "https";
		process.env.SANDBOX_BASE_DOMAIN = "sandboxes.marriable.dev";

		expect(buildSandboxAccessUrl("vm-demo-abc")).toEqual({
			hostname: "vm-demo-abc.sandboxes.marriable.dev",
			accessUrl: "https://vm-demo-abc.sandboxes.marriable.dev",
		});

		if (prevScheme === undefined) delete process.env.SANDBOX_SCHEME;
		else process.env.SANDBOX_SCHEME = prevScheme;
		if (prevDomain === undefined) delete process.env.SANDBOX_BASE_DOMAIN;
		else process.env.SANDBOX_BASE_DOMAIN = prevDomain;
	});

	it("validates and normalizes neonesta.me publish subdomains", () => {
		expect(normalizeAndValidateSubdomain("My-App.neonesta.me")).toBe("my-app");
		expect(normalizeAndValidateSubdomain("pomodoro-1")).toBe("pomodoro-1");
		expect(() => normalizeAndValidateSubdomain("mcp")).toThrow("reserved");
		expect(() => normalizeAndValidateSubdomain("bookmington")).toThrow(
			"reserved",
		);
		expect(() => normalizeAndValidateSubdomain("!!!")).toThrow("Invalid");
		expect(isPlatformTool("publish_subdomain")).toBe(true);
		expect(isPlatformTool("unpublish_subdomain")).toBe(true);
		expect(isPlatformTool("shell_exec")).toBe(false);
	});

	it("builds persistent PVC and Recreate Deployment specs with workspace seeding", () => {
		expect(pvcNameForVm("vm-demo-abc")).toBe("pvc-vm-demo-abc");

		const pvc = buildWorkspacePvcObject(
			"marriable-sandboxes",
			"vm-demo-abc",
			"5Gi",
			"local-path",
		);
		expect(pvc.metadata.name).toBe("pvc-vm-demo-abc");
		expect(pvc.metadata.namespace).toBe("marriable-sandboxes");
		expect(pvc.metadata.labels).toMatchObject({
			"app.kubernetes.io/managed-by": "marriable",
			"marriable.dev/vm": "vm-demo-abc",
		});
		expect(pvc.spec.accessModes).toEqual(["ReadWriteOnce"]);
		expect(pvc.spec.resources.requests.storage).toBe("5Gi");
		expect(pvc.spec.storageClassName).toBe("local-path");

		const deploy = buildDeploymentObject(
			"marriable-sandboxes",
			"vm-demo-abc",
			"ghcr.io/agent-infra/sandbox:latest",
			"worker1",
			"pvc-vm-demo-abc",
		);
		expect(deploy.spec.strategy.type).toBe("Recreate");
		expect(deploy.spec.template.spec.volumes).toEqual([
			{
				name: "workspace",
				persistentVolumeClaim: { claimName: "pvc-vm-demo-abc" },
			},
		]);
		expect("initContainers" in deploy.spec.template.spec).toBe(false);
		expect(deploy.spec.template.spec.containers[0].volumeMounts).toEqual([
			{ name: "workspace", mountPath: "/home/gem" },
		]);
	});

	it("resolves sandbox provider from environment", () => {
		const prev = process.env.SANDBOX_PROVIDER;
		process.env.SANDBOX_PROVIDER = "kubernetes";
		expect(getSandboxProvider()).toBe("kubernetes");
		process.env.SANDBOX_PROVIDER = "docker";
		expect(getSandboxProvider()).toBe("docker");
		if (prev === undefined) delete process.env.SANDBOX_PROVIDER;
		else process.env.SANDBOX_PROVIDER = prev;
	});
});

describe("Tool output head+tail truncation contract", () => {
	it("preserves both head and tail when output exceeds 3000 chars", () => {
		const HEAD = 1000;
		const TAIL = 2000;
		const MAX = 3000;
		const truncate = (text: string) => {
			if (text.length <= MAX) return text;
			const omitted = text.length - HEAD - TAIL;
			return `${text.slice(0, HEAD)}\n...[truncated ${omitted} chars]...\n${text.slice(-TAIL)}`;
		};

		const longOut = `${"A".repeat(1500)}MIDDLE_MARKER${"Z".repeat(2500)}ERROR_AT_TAIL`;
		const result = truncate(longOut);
		expect(result.startsWith("A".repeat(HEAD))).toBe(true);
		expect(result.endsWith("ERROR_AT_TAIL")).toBe(true);
		expect(result).toContain("...[truncated");
	});
});

describe("Auth session guard contract", () => {
	it("rejects unauthorized calls when session is null", async () => {
		const checkOwnership = vi.fn(
			async (userId: string | null, ownerId: string) => {
				if (!userId || userId !== ownerId) {
					throw new Error("Project not found or access denied");
				}
				return true;
			},
		);

		await expect(checkOwnership(null, "user-1")).rejects.toThrow(
			"access denied",
		);
		await expect(checkOwnership("user-2", "user-1")).rejects.toThrow(
			"access denied",
		);
		await expect(checkOwnership("user-1", "user-1")).resolves.toBe(true);
	});
});
