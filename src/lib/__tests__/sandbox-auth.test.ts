import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockDbLimit } = vi.hoisted(() => ({
	mockDbLimit: vi.fn(),
}));

vi.mock("#/index", () => ({
	db: {
		select: () => ({
			from: () => ({
				where: () => ({
					limit: mockDbLimit,
				}),
			}),
		}),
	},
	pool: { query: vi.fn() },
}));

import {
	extractVmNameFromHost,
	isSandboxAuthRequired,
	parseCookieValue,
	SANDBOX_AUTH_COOKIE_NAME,
	sanitizeRedirectPath,
	signSandboxAccessToken,
	verifySandboxAccessToken,
} from "#/lib/sandbox/access-token.server";
import {
	clearOwnershipCache,
	invalidateOwnershipCacheForProject,
	verifyUserOwnsSandbox,
} from "#/lib/sandbox/ownership-cache.server";
import { verifySandboxRequest } from "#/routes/api/sandbox/verify";

const TEST_SECRET = "test-sandbox-signing-secret-32-chars";
const BASE_NOW_SEC = 1_750_000_000;

const ENV_KEYS = [
	"SANDBOX_AUTH_REQUIRED",
	"SANDBOX_AUTH_SECRET",
	"BETTER_AUTH_SECRET",
] as const;

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
	for (const key of ENV_KEYS) {
		savedEnv.set(key, process.env[key]);
	}
	clearOwnershipCache();
	mockDbLimit.mockReset();
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		const prev = savedEnv.get(key);
		if (prev === undefined) delete process.env[key];
		else process.env[key] = prev;
	}
	clearOwnershipCache();
});

describe("signSandboxAccessToken and verifySandboxAccessToken", () => {
	it("signs and verifies a valid token", () => {
		const token = signSandboxAccessToken({
			userId: "user-alice",
			projectId: 42,
			vmName: "VM-Alice-42",
			ttlSeconds: 3600,
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});

		const result = verifySandboxAccessToken(token, {
			expectedVmName: "vm-alice-42",
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC + 100,
		});

		expect(result).toEqual({
			ok: true,
			payload: {
				sub: "user-alice",
				prj: 42,
				vm: "vm-alice-42",
				exp: BASE_NOW_SEC + 3600,
			},
		});
	});

	it("defaults TTL to 7200 seconds", () => {
		const token = signSandboxAccessToken({
			userId: "user-alice",
			projectId: 7,
			vmName: "vm-default-ttl",
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});

		const result = verifySandboxAccessToken(token, {
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC + 7199,
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.payload.exp).toBe(BASE_NOW_SEC + 7200);
		}
	});

	it("rejects tampered payload", () => {
		const token = signSandboxAccessToken({
			userId: "user-alice",
			projectId: 42,
			vmName: "vm-alice-42",
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});
		const [, sig] = token.split(".");
		const tamperedPayload = Buffer.from(
			JSON.stringify({
				sub: "user-attacker",
				prj: 42,
				vm: "vm-alice-42",
				exp: BASE_NOW_SEC + 7200,
			}),
			"utf8",
		).toString("base64url");

		const result = verifySandboxAccessToken(`${tamperedPayload}.${sig}`, {
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});

		expect(result.ok).toBe(false);
	});

	it("rejects tampered signature", () => {
		const token = signSandboxAccessToken({
			userId: "user-alice",
			projectId: 42,
			vmName: "vm-alice-42",
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});
		const [payloadB64, sigB64] = token.split(".");
		const flippedChar = sigB64.startsWith("A") ? "B" : "A";
		const tamperedSig = `${flippedChar}${sigB64.slice(1)}`;

		const result = verifySandboxAccessToken(`${payloadB64}.${tamperedSig}`, {
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});

		expect(result.ok).toBe(false);
	});

	it("rejects expired token", () => {
		const token = signSandboxAccessToken({
			userId: "user-alice",
			projectId: 42,
			vmName: "vm-alice-42",
			ttlSeconds: 60,
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});

		const atExpiry = verifySandboxAccessToken(token, {
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC + 60,
		});
		expect(atExpiry.ok).toBe(false);

		const afterExpiry = verifySandboxAccessToken(token, {
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC + 61,
		});
		expect(afterExpiry.ok).toBe(false);
	});

	it("rejects cross-VM replay when expectedVmName does not match", () => {
		const token = signSandboxAccessToken({
			userId: "user-alice",
			projectId: 42,
			vmName: "vm-user-a",
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});

		const result = verifySandboxAccessToken(token, {
			expectedVmName: "vm-user-b",
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC + 10,
		});

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toContain("mismatch");
		}
	});

	it("rejects malformed tokens without two non-empty segments", () => {
		expect(
			verifySandboxAccessToken("not-a-valid-token", { secret: TEST_SECRET }).ok,
		).toBe(false);
		expect(verifySandboxAccessToken("a.b.c", { secret: TEST_SECRET }).ok).toBe(
			false,
		);
		expect(verifySandboxAccessToken(".sig", { secret: TEST_SECRET }).ok).toBe(
			false,
		);
		expect(verifySandboxAccessToken("pay.", { secret: TEST_SECRET }).ok).toBe(
			false,
		);
	});

	it("throws a clear error when no signing secret is configured", () => {
		delete process.env.SANDBOX_AUTH_SECRET;
		delete process.env.BETTER_AUTH_SECRET;

		expect(() =>
			signSandboxAccessToken({
				userId: "user-alice",
				projectId: 1,
				vmName: "vm-1",
			}),
		).toThrow("SANDBOX_AUTH_SECRET");
	});

	it("reads SANDBOX_AUTH_REQUIRED env flag accurately", () => {
		process.env.SANDBOX_AUTH_REQUIRED = "true";
		expect(isSandboxAuthRequired()).toBe(true);

		process.env.SANDBOX_AUTH_REQUIRED = "false";
		expect(isSandboxAuthRequired()).toBe(false);

		delete process.env.SANDBOX_AUTH_REQUIRED;
		expect(isSandboxAuthRequired()).toBe(false);
	});
});

describe("extractVmNameFromHost", () => {
	it("strips port, lowercases, and extracts leftmost DNS label", () => {
		expect(extractVmNameFromHost("vm-app-1.127.0.0.1.nip.io:18080")).toBe(
			"vm-app-1",
		);
		expect(extractVmNameFromHost("  VM-User-A.Sandboxes.Example.COM  ")).toBe(
			"vm-user-a",
		);
		expect(
			extractVmNameFromHost("vm-foo.sandboxes.example.com:443, proxy.local"),
		).toBe("vm-foo");
	});

	it("returns null for missing or invalid host headers", () => {
		expect(extractVmNameFromHost(null)).toBeNull();
		expect(extractVmNameFromHost(undefined)).toBeNull();
		expect(extractVmNameFromHost("")).toBeNull();
		expect(extractVmNameFromHost("localhost:3000")).toBeNull();
		expect(extractVmNameFromHost(".sandboxes.example.com")).toBeNull();
		expect(extractVmNameFromHost("bad_host.sandboxes.example.com")).toBeNull();
		expect(extractVmNameFromHost("evil.com/path")).toBeNull();
		expect(extractVmNameFromHost("[::1]:8080")).toBeNull();
	});
});

describe("parseCookieValue", () => {
	it("extracts named cookie from multi-cookie header", () => {
		const header = `other=abc; ${SANDBOX_AUTH_COOKIE_NAME}=tok.sig123; theme=dark`;
		expect(parseCookieValue(header, SANDBOX_AUTH_COOKIE_NAME)).toBe(
			"tok.sig123",
		);
	});

	it("returns null when cookie is missing or empty", () => {
		expect(parseCookieValue(null, SANDBOX_AUTH_COOKIE_NAME)).toBeNull();
		expect(parseCookieValue("a=1; b=2", SANDBOX_AUTH_COOKIE_NAME)).toBeNull();
		expect(
			parseCookieValue(
				`${SANDBOX_AUTH_COOKIE_NAME}=`,
				SANDBOX_AUTH_COOKIE_NAME,
			),
		).toBeNull();
	});
});

describe("sanitizeRedirectPath", () => {
	it("blocks protocol-relative URLs, external URLs, and CRLF injection", () => {
		expect(sanitizeRedirectPath("//evil.com")).toBe("/");
		expect(sanitizeRedirectPath("//evil.com/path")).toBe("/");
		expect(sanitizeRedirectPath("/\\evil.com")).toBe("/");
		expect(sanitizeRedirectPath("https://evil.com")).toBe("/");
		expect(sanitizeRedirectPath("http://evil.com/vnc")).toBe("/");
		expect(sanitizeRedirectPath("/ok\r\nSet-Cookie: pwn=1")).toBe("/");
		expect(sanitizeRedirectPath("/ok\nnext")).toBe("/");
		expect(sanitizeRedirectPath(null)).toBe("/");
		expect(sanitizeRedirectPath("")).toBe("/");
	});

	it("preserves safe relative paths with query parameters", () => {
		expect(sanitizeRedirectPath("/vnc/index.html?autoconnect=true")).toBe(
			"/vnc/index.html?autoconnect=true",
		);
		expect(sanitizeRedirectPath("/code-server/?folder=/home/gem")).toBe(
			"/code-server/?folder=/home/gem",
		);
		expect(sanitizeRedirectPath("/")).toBe("/");
	});
});

describe("verifyUserOwnsSandbox", () => {
	it("returns true for matching owner and VM name", async () => {
		const finder = vi
			.fn()
			.mockResolvedValue("k8s:marriable-sandboxes:vm-project-42");

		const owns = await verifyUserOwnsSandbox(
			"user-1",
			42,
			"VM-Project-42",
			finder,
		);

		expect(owns).toBe(true);
		expect(finder).toHaveBeenCalledWith(42, "user-1");
	});

	it("returns false for wrong VM name or null containerId", async () => {
		const wrongVmFinder = vi
			.fn()
			.mockResolvedValue("k8s:marriable-sandboxes:vm-other");
		expect(
			await verifyUserOwnsSandbox("user-1", 42, "vm-project-42", wrongVmFinder),
		).toBe(false);

		const nullFinder = vi.fn().mockResolvedValue(null);
		expect(
			await verifyUserOwnsSandbox("user-1", 42, "vm-project-42", nullFinder),
		).toBe(false);

		const nonK8sFinder = vi.fn().mockResolvedValue("docker-container-123");
		expect(
			await verifyUserOwnsSandbox("user-1", 42, "vm-project-42", nonK8sFinder),
		).toBe(false);
	});

	it("caches positive lookups and invalidates per project", async () => {
		mockDbLimit.mockResolvedValue([
			{ containerId: "k8s:marriable-sandboxes:vm-cached-42" },
		]);

		expect(await verifyUserOwnsSandbox("user-1", 42, "vm-cached-42")).toBe(
			true,
		);
		expect(await verifyUserOwnsSandbox("user-1", 42, "vm-cached-42")).toBe(
			true,
		);
		expect(mockDbLimit).toHaveBeenCalledTimes(1);

		// Also cache another project to verify targeted invalidation
		mockDbLimit.mockResolvedValueOnce([
			{ containerId: "k8s:marriable-sandboxes:vm-other-99" },
		]);
		expect(await verifyUserOwnsSandbox("user-1", 99, "vm-other-99")).toBe(true);
		expect(mockDbLimit).toHaveBeenCalledTimes(2);

		invalidateOwnershipCacheForProject(42);

		// Project 99 remains cached
		expect(await verifyUserOwnsSandbox("user-1", 99, "vm-other-99")).toBe(true);
		expect(mockDbLimit).toHaveBeenCalledTimes(2);

		// Project 42 re-queries DB after invalidation
		mockDbLimit.mockResolvedValueOnce([]);
		expect(await verifyUserOwnsSandbox("user-1", 42, "vm-cached-42")).toBe(
			false,
		);
		expect(mockDbLimit).toHaveBeenCalledTimes(3);
	});

	it("does not cache negative ownership lookups", async () => {
		mockDbLimit.mockResolvedValueOnce([]);
		expect(await verifyUserOwnsSandbox("user-1", 55, "vm-new-55")).toBe(false);

		mockDbLimit.mockResolvedValueOnce([
			{ containerId: "k8s:marriable-sandboxes:vm-new-55" },
		]);
		expect(await verifyUserOwnsSandbox("user-1", 55, "vm-new-55")).toBe(true);
		expect(mockDbLimit).toHaveBeenCalledTimes(2);
	});
});

describe("verifySandboxRequest", () => {
	it("returns 400 when host header is missing or invalid", async () => {
		const req = new Request("http://internal/api/sandbox/verify", {
			headers: { host: "localhost:3000" },
		});

		const res = await verifySandboxRequest(req, {
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});

		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "Missing sandbox host" });
	});

	it("returns 401 when token is missing", async () => {
		const req = new Request("http://internal/api/sandbox/verify", {
			headers: {
				"x-original-host": "vm-user-a.sandboxes.example.com",
			},
		});

		const res = await verifySandboxRequest(req, {
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});

		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({
			error: "Sandbox authentication required",
		});
	});

	it("returns 200 with identity headers for valid X-Sandbox-Token, Authorization Bearer, Cookie, and query token", async () => {
		const token = signSandboxAccessToken({
			userId: "user-a",
			projectId: 101,
			vmName: "vm-user-a",
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});
		const verifyOwnership = vi.fn().mockResolvedValue(true);

		const cases = [
			new Request("http://internal/api/sandbox/verify", {
				headers: {
					"x-original-host": "vm-user-a.sandboxes.example.com:18080",
					"x-sandbox-token": token,
				},
			}),
			new Request("http://internal/api/sandbox/verify", {
				headers: {
					"x-original-host": "vm-user-a.sandboxes.example.com",
					authorization: `Bearer ${token}`,
				},
			}),
			new Request("http://internal/api/sandbox/verify", {
				headers: {
					"x-original-host": "vm-user-a.sandboxes.example.com",
					cookie: `session=foo; ${SANDBOX_AUTH_COOKIE_NAME}=${token}`,
				},
			}),
			new Request(
				`http://internal/api/sandbox/verify?token=${encodeURIComponent(token)}`,
				{
					headers: {
						"x-original-host": "vm-user-a.sandboxes.example.com",
					},
				},
			),
		];

		for (const req of cases) {
			const res = await verifySandboxRequest(req, {
				verifyOwnership,
				secret: TEST_SECRET,
				nowSec: BASE_NOW_SEC + 5,
			});

			expect(res.status).toBe(200);
			expect(res.headers.get("X-Marriable-User")).toBe("user-a");
			expect(res.headers.get("X-Marriable-Project")).toBe("101");
			expect(res.headers.get("X-Marriable-Vm")).toBe("vm-user-a");
			expect(res.headers.get("Cache-Control")).toBe("no-store");
		}

		expect(verifyOwnership).toHaveBeenCalledTimes(cases.length);
		expect(verifyOwnership).toHaveBeenCalledWith("user-a", 101, "vm-user-a");
	});

	it("returns 401 when token for vm-user-a is sent against vm-user-b host", async () => {
		const token = signSandboxAccessToken({
			userId: "user-a",
			projectId: 101,
			vmName: "vm-user-a",
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});
		const verifyOwnership = vi.fn().mockResolvedValue(true);

		const req = new Request("http://internal/api/sandbox/verify", {
			headers: {
				"x-original-host": "vm-user-b.sandboxes.example.com",
				cookie: `${SANDBOX_AUTH_COOKIE_NAME}=${token}`,
			},
		});

		const res = await verifySandboxRequest(req, {
			verifyOwnership,
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC + 5,
		});

		expect(res.status).toBe(401);
		expect(verifyOwnership).not.toHaveBeenCalled();
	});

	it("returns 403 when token is valid but verifyOwnership returns false", async () => {
		const token = signSandboxAccessToken({
			userId: "user-a",
			projectId: 101,
			vmName: "vm-user-a",
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC,
		});
		const verifyOwnership = vi.fn().mockResolvedValue(false);

		const req = new Request("http://internal/api/sandbox/verify", {
			headers: {
				"x-original-host": "vm-user-a.sandboxes.example.com",
				"x-sandbox-token": token,
			},
		});

		const res = await verifySandboxRequest(req, {
			verifyOwnership,
			secret: TEST_SECRET,
			nowSec: BASE_NOW_SEC + 5,
		});

		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({
			error: "Forbidden: requester does not own this sandbox",
		});
		expect(verifyOwnership).toHaveBeenCalledWith("user-a", 101, "vm-user-a");
	});
});
