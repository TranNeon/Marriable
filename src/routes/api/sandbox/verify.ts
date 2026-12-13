import { createFileRoute } from "@tanstack/react-router";
import {
	extractVmNameFromHost,
	parseCookieValue,
	SANDBOX_AUTH_COOKIE_NAME,
	verifySandboxAccessToken,
} from "#/lib/sandbox/access-token.server";
import { verifyUserOwnsSandbox } from "#/lib/sandbox/ownership-cache.server";

export interface VerifySandboxRequestDeps {
	verifyOwnership?: (
		userId: string,
		projectId: number,
		vmName: string,
	) => Promise<boolean>;
	secret?: string;
	nowSec?: number;
}

function jsonResponse(
	body: Record<string, unknown>,
	status: number,
	extraHeaders?: Record<string, string>,
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
			...extraHeaders,
		},
	});
}

function extractSandboxToken(request: Request): string | null {
	const headerToken = request.headers.get("x-sandbox-token")?.trim();
	if (headerToken) return headerToken;

	const authHeader = request.headers.get("authorization")?.trim();
	if (authHeader) {
		const match = authHeader.match(/^Bearer\s+(.+)$/i);
		const bearerToken = match?.[1]?.trim();
		if (bearerToken) return bearerToken;
	}

	const cookieToken = parseCookieValue(
		request.headers.get("cookie"),
		SANDBOX_AUTH_COOKIE_NAME,
	)?.trim();
	if (cookieToken) return cookieToken;

	try {
		const url = new URL(request.url);
		const queryToken = url.searchParams.get("token")?.trim();
		if (queryToken) return queryToken;
	} catch {
		// Ignore non-absolute request URLs
	}

	return null;
}

export async function verifySandboxRequest(
	request: Request,
	deps?: VerifySandboxRequestDeps,
): Promise<Response> {
	const host =
		request.headers.get("x-original-host") ||
		request.headers.get("x-forwarded-host") ||
		request.headers.get("host");
	const vmName = extractVmNameFromHost(host);
	if (!vmName) {
		return jsonResponse({ error: "Missing sandbox host" }, 400);
	}

	const token = extractSandboxToken(request);
	if (!token) {
		return jsonResponse({ error: "Sandbox authentication required" }, 401);
	}

	let verified: ReturnType<typeof verifySandboxAccessToken>;
	try {
		verified = verifySandboxAccessToken(token, {
			expectedVmName: vmName,
			secret: deps?.secret,
			nowSec: deps?.nowSec,
		});
	} catch (err) {
		const message =
			err instanceof Error ? err.message : "Sandbox authentication unavailable";
		return jsonResponse({ error: message }, 500);
	}

	if (!verified.ok) {
		return jsonResponse({ error: verified.reason }, 401);
	}

	const verifyOwnership = deps?.verifyOwnership ?? verifyUserOwnsSandbox;
	const owns = await verifyOwnership(
		verified.payload.sub,
		verified.payload.prj,
		vmName,
	);
	if (!owns) {
		return jsonResponse(
			{ error: "Forbidden: requester does not own this sandbox" },
			403,
		);
	}

	return jsonResponse(
		{
			ok: true,
			userId: verified.payload.sub,
			projectId: verified.payload.prj,
			vmName,
		},
		200,
		{
			"X-Marriable-User": verified.payload.sub,
			"X-Marriable-Project": String(verified.payload.prj),
			"X-Marriable-Vm": vmName,
		},
	);
}

export const Route = createFileRoute("/api/sandbox/verify")({
	server: {
		handlers: {
			GET: async ({ request }: { request: Request }) => {
				return await verifySandboxRequest(request);
			},
		},
	},
});
