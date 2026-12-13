import { createHmac, timingSafeEqual } from "node:crypto";

export const SANDBOX_AUTH_COOKIE_NAME = "marriable_sandbox_token";

const DEFAULT_TOKEN_TTL_SECONDS = 7200;

export interface SandboxTokenPayload {
	sub: string;
	prj: number;
	vm: string;
	exp: number;
}

export function isSandboxAuthRequired(): boolean {
	return process.env.SANDBOX_AUTH_REQUIRED === "true";
}

function getSigningSecret(overrideSecret?: string): string {
	const secret =
		overrideSecret?.trim() ||
		process.env.SANDBOX_AUTH_SECRET?.trim() ||
		process.env.BETTER_AUTH_SECRET?.trim();
	if (!secret) {
		throw new Error(
			"Sandbox auth signing secret is not configured. Set SANDBOX_AUTH_SECRET or BETTER_AUTH_SECRET.",
		);
	}
	return secret;
}

export function signSandboxAccessToken(params: {
	userId: string;
	projectId: number;
	vmName: string;
	ttlSeconds?: number;
	secret?: string;
	nowSec?: number;
}): string {
	const signingSecret = getSigningSecret(params.secret);
	const now = params.nowSec ?? Math.floor(Date.now() / 1000);
	const ttlSeconds = params.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS;
	const payload: SandboxTokenPayload = {
		sub: params.userId,
		prj: params.projectId,
		vm: params.vmName.toLowerCase(),
		exp: now + ttlSeconds,
	};
	const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
		"base64url",
	);
	const sigB64 = createHmac("sha256", signingSecret)
		.update(payloadB64)
		.digest("base64url");
	return `${payloadB64}.${sigB64}`;
}

export function verifySandboxAccessToken(
	token: string,
	options?: { expectedVmName?: string; secret?: string; nowSec?: number },
): { ok: true; payload: SandboxTokenPayload } | { ok: false; reason: string } {
	if (typeof token !== "string") {
		return { ok: false, reason: "Malformed sandbox token" };
	}

	const parts = token.split(".");
	if (parts.length !== 2 || !parts[0] || !parts[1]) {
		return { ok: false, reason: "Malformed sandbox token" };
	}

	const [payloadB64, sigB64] = parts;
	const signingSecret = getSigningSecret(options?.secret);
	const expectedSigB64 = createHmac("sha256", signingSecret)
		.update(payloadB64)
		.digest("base64url");

	const providedBuf = Buffer.from(sigB64, "utf8");
	const expectedBuf = Buffer.from(expectedSigB64, "utf8");
	if (
		providedBuf.length !== expectedBuf.length ||
		!timingSafeEqual(providedBuf, expectedBuf)
	) {
		return { ok: false, reason: "Invalid sandbox token signature" };
	}

	let parsed: unknown;
	try {
		const decoded = Buffer.from(payloadB64, "base64url").toString("utf8");
		parsed = JSON.parse(decoded);
	} catch {
		return { ok: false, reason: "Malformed sandbox token payload" };
	}

	if (typeof parsed !== "object" || parsed === null) {
		return { ok: false, reason: "Invalid sandbox token payload" };
	}

	const candidate = parsed as Record<string, unknown>;
	if (typeof candidate.sub !== "string" || candidate.sub.trim().length === 0) {
		return { ok: false, reason: "Invalid sandbox token subject" };
	}
	if (
		typeof candidate.prj !== "number" ||
		!Number.isInteger(candidate.prj) ||
		candidate.prj <= 0
	) {
		return { ok: false, reason: "Invalid sandbox token project" };
	}
	if (typeof candidate.vm !== "string" || candidate.vm.trim().length === 0) {
		return { ok: false, reason: "Invalid sandbox token VM" };
	}
	if (typeof candidate.exp !== "number" || !Number.isFinite(candidate.exp)) {
		return { ok: false, reason: "Invalid sandbox token expiration" };
	}

	const now = options?.nowSec ?? Math.floor(Date.now() / 1000);
	if (candidate.exp <= now) {
		return { ok: false, reason: "Sandbox token expired" };
	}

	const normalizedVm = candidate.vm.toLowerCase();
	if (
		options?.expectedVmName &&
		normalizedVm !== options.expectedVmName.toLowerCase()
	) {
		return { ok: false, reason: "Sandbox token VM mismatch" };
	}

	return {
		ok: true,
		payload: {
			sub: candidate.sub,
			prj: candidate.prj,
			vm: normalizedVm,
			exp: candidate.exp,
		},
	};
}

export function extractVmNameFromHost(
	hostHeader: string | null | undefined,
): string | null {
	if (!hostHeader) return null;
	const firstHost = hostHeader.split(",")[0]?.trim().toLowerCase() ?? "";
	if (!firstHost || firstHost.startsWith("[")) return null;

	const withoutPort = firstHost.replace(/:\d+$/, "");
	if (!/^[a-z0-9.-]+$/.test(withoutPort)) return null;

	const dotIndex = withoutPort.indexOf(".");
	if (dotIndex <= 0) return null;

	const label = withoutPort.slice(0, dotIndex);
	if (!/^[a-z0-9-]+$/.test(label)) return null;

	return label;
}

export function parseCookieValue(
	cookieHeader: string | null | undefined,
	name: string,
): string | null {
	if (!cookieHeader || !name) return null;

	const segments = cookieHeader.split(";");
	for (const segment of segments) {
		const eqIdx = segment.indexOf("=");
		if (eqIdx === -1) continue;

		const cookieName = segment.slice(0, eqIdx).trim();
		if (cookieName !== name) continue;

		let rawValue = segment.slice(eqIdx + 1).trim();
		if (
			rawValue.startsWith('"') &&
			rawValue.endsWith('"') &&
			rawValue.length >= 2
		) {
			rawValue = rawValue.slice(1, -1);
		}
		if (!rawValue) return null;

		try {
			return decodeURIComponent(rawValue);
		} catch {
			return rawValue;
		}
	}

	return null;
}

export function sanitizeRedirectPath(
	rawPath: string | null | undefined,
): string {
	if (!rawPath) return "/";
	if (
		!rawPath.startsWith("/") ||
		rawPath.startsWith("//") ||
		rawPath.startsWith("/\\") ||
		rawPath.includes("\r") ||
		rawPath.includes("\n")
	) {
		return "/";
	}
	return rawPath;
}
