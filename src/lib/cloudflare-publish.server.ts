import type { ChatCompletionTool } from "openai/resources/index.mjs";
import {
	defaultKubeClient,
	getKubeConfig,
	type KubeClient,
} from "#/lib/k8s/client.server";
import { parseK8sContainerId } from "#/lib/k8s/manifests";
import {
	deletePublishedK8sService,
	listPublishedK8sServicesForProject,
	upsertPublishedK8sService,
} from "#/lib/k8s/publish-service.server";
import { findContainerIdForProject } from "#/lib/repositories/project.repo";

const RESERVED_SUBDOMAINS = new Set([
	"www",
	"mcp",
	"booking",
	"bookmington",
	"api",
	"mail",
	"smtp",
	"imap",
	"admin",
	"app",
	"marriable",
	"cloudflare",
	"ns1",
	"ns2",
	"status",
	"dashboard",
	"auth",
]);

const SUBDOMAIN_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export interface PublishConfig {
	apiToken: string;
	zoneId: string;
	tunnelId: string;
	baseDomain: string;
}

export function getPublishBaseDomain(): string {
	return (
		process.env.PUBLISH_BASE_DOMAIN?.trim() || "neonesta.me"
	).toLowerCase();
}

export function getPublishConfig(): PublishConfig {
	const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim() || "";
	const zoneId = process.env.CLOUDFLARE_ZONE_ID?.trim() || "";
	const tunnelId = process.env.CLOUDFLARE_TUNNEL_ID?.trim() || "";
	const baseDomain = getPublishBaseDomain();

	if (!apiToken || !zoneId || !tunnelId) {
		throw new Error(
			"Cloudflare publishing is not configured (missing CLOUDFLARE_API_TOKEN, CLOUDFLARE_ZONE_ID, or CLOUDFLARE_TUNNEL_ID).",
		);
	}

	return { apiToken, zoneId, tunnelId, baseDomain };
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeAndValidateSubdomain(
	raw: string,
	baseDomain = getPublishBaseDomain(),
): string {
	const domainSuffixPattern = new RegExp(
		`\\.${escapeRegExp(baseDomain)}$`,
		"i",
	);
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(domainSuffixPattern, "")
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");

	if (!cleaned || !SUBDOMAIN_REGEX.test(cleaned)) {
		throw new Error(
			`Invalid subdomain "${raw}". Use 1-40 lowercase letters, digits, or hyphens (must start and end with a letter or digit).`,
		);
	}
	if (RESERVED_SUBDOMAINS.has(cleaned)) {
		throw new Error(
			`Subdomain "${cleaned}" is reserved. Please choose another subdomain name.`,
		);
	}
	return cleaned;
}

interface CfDnsRecord {
	id: string;
	type: string;
	name: string;
	content: string;
	proxied?: boolean;
}

interface CfApiResponse<T> {
	success: boolean;
	errors?: Array<{ code: number; message: string }>;
	result: T;
}

export interface PublishDeps {
	fetchImpl?: typeof fetch;
	kubeClient?: KubeClient;
	findContainerId?: (prjId: number, userId?: string) => Promise<string | null>;
}

async function cfRequest<T>(
	cfg: PublishConfig,
	method: "GET" | "POST" | "PUT" | "DELETE",
	path: string,
	body?: unknown,
	fetchImpl: typeof fetch = fetch,
): Promise<T> {
	const res = await fetchImpl(`https://api.cloudflare.com/client/v4${path}`, {
		method,
		headers: {
			Authorization: `Bearer ${cfg.apiToken}`,
			"Content-Type": "application/json",
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
		signal: AbortSignal.timeout(15_000),
	});

	const data = (await res.json()) as CfApiResponse<T>;
	if (!res.ok || !data.success) {
		const errText =
			data.errors?.map((e) => `${e.code}: ${e.message}`).join("; ") ||
			`HTTP ${res.status}`;
		throw new Error(`Cloudflare API error: ${errText}`);
	}
	return data.result;
}

async function upsertCloudflareTunnelCname(
	cfg: PublishConfig,
	hostname: string,
	fetchImpl: typeof fetch = fetch,
): Promise<CfDnsRecord> {
	const target = `${cfg.tunnelId}.cfargotunnel.com`;
	const existing = await cfRequest<CfDnsRecord[]>(
		cfg,
		"GET",
		`/zones/${cfg.zoneId}/dns_records?name=${encodeURIComponent(hostname)}`,
		undefined,
		fetchImpl,
	);

	if (existing.length > 0) {
		const current = existing[0];
		if (current.type !== "CNAME" || current.content !== target) {
			throw new Error(
				`DNS record "${hostname}" already points to an external target (${current.type} ${current.content}). Choose a different subdomain.`,
			);
		}
		if (!current.proxied) {
			return cfRequest<CfDnsRecord>(
				cfg,
				"PUT",
				`/zones/${cfg.zoneId}/dns_records/${current.id}`,
				{
					type: "CNAME",
					name: hostname,
					content: target,
					ttl: 1,
					proxied: true,
					comment: "Managed by Marriable AI sandbox publish_subdomain",
				},
				fetchImpl,
			);
		}
		return current;
	}

	return cfRequest<CfDnsRecord>(
		cfg,
		"POST",
		`/zones/${cfg.zoneId}/dns_records`,
		{
			type: "CNAME",
			name: hostname,
			content: target,
			ttl: 1,
			proxied: true,
			comment: "Managed by Marriable AI sandbox publish_subdomain",
		},
		fetchImpl,
	);
}

async function deleteCloudflareTunnelCname(
	cfg: PublishConfig,
	hostname: string,
	fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
	const target = `${cfg.tunnelId}.cfargotunnel.com`;
	const existing = await cfRequest<CfDnsRecord[]>(
		cfg,
		"GET",
		`/zones/${cfg.zoneId}/dns_records?name=${encodeURIComponent(hostname)}`,
		undefined,
		fetchImpl,
	);
	const matching = existing.find(
		(r) => r.type === "CNAME" && r.content === target,
	);
	if (!matching) return false;

	await cfRequest(
		cfg,
		"DELETE",
		`/zones/${cfg.zoneId}/dns_records/${matching.id}`,
		undefined,
		fetchImpl,
	);
	return true;
}

export async function publishSubdomainForProject(
	params: {
		prjId: number;
		userId: string;
		subdomain: string;
		port: number;
	},
	deps?: PublishDeps,
): Promise<{
	url: string;
	hostname: string;
	subdomain: string;
	port: number;
	serviceName: string;
	status: "published";
}> {
	const { prjId, userId, port } = params;
	const fetchImpl = deps?.fetchImpl ?? fetch;
	const kubeClient = deps?.kubeClient ?? defaultKubeClient;
	const findContainerId = deps?.findContainerId ?? findContainerIdForProject;

	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(
			`Invalid port "${port}". Port must be an integer between 1 and 65535.`,
		);
	}
	if (port === 8080) {
		throw new Error(
			"Port 8080 is reserved for internal sandbox services (VNC/code-server/MCP). Host your webpage on another port such as 8000, 3000, or 5173.",
		);
	}

	const containerId = await findContainerId(prjId, userId);
	if (!containerId) {
		throw new Error("Project sandbox not found or access denied.");
	}
	const parsed = parseK8sContainerId(containerId);
	if (!parsed) {
		throw new Error(
			"Public subdomain forwarding is only supported for Kubernetes sandboxes.",
		);
	}

	const cfg = getPublishConfig();
	const subdomain = normalizeAndValidateSubdomain(
		params.subdomain,
		cfg.baseDomain,
	);
	const hostname = `${subdomain}.${cfg.baseDomain}`;

	// 1. Register/update the K8s ClusterIP Service pub-<subdomain> -> pod:<port>
	const svcInfo = await upsertPublishedK8sService(
		{
			namespace: parsed.namespace,
			subdomain,
			hostname,
			vmName: parsed.name,
			prjId,
			targetPort: port,
		},
		kubeClient,
	);

	// 2. Ensure Cloudflare DNS CNAME <subdomain>.neonesta.me -> <tunnelId>.cfargotunnel.com
	try {
		await upsertCloudflareTunnelCname(cfg, hostname, fetchImpl);
	} catch (err) {
		// Roll back K8s Service if Cloudflare DNS rejected the hostname
		await deletePublishedK8sService(
			{
				namespace: parsed.namespace,
				subdomain,
				prjId,
			},
			kubeClient,
		).catch(() => {});
		throw err;
	}

	return {
		url: `https://${hostname}`,
		hostname,
		subdomain,
		port,
		serviceName: svcInfo.serviceName,
		status: "published",
	};
}

export async function unpublishSubdomainForProject(
	params: {
		prjId: number;
		userId: string;
		subdomain: string;
	},
	deps?: PublishDeps,
): Promise<{ hostname: string; removed: boolean }> {
	const { prjId, userId } = params;
	const fetchImpl = deps?.fetchImpl ?? fetch;
	const kubeClient = deps?.kubeClient ?? defaultKubeClient;
	const findContainerId = deps?.findContainerId ?? findContainerIdForProject;

	const containerId = await findContainerId(prjId, userId);
	if (!containerId) {
		throw new Error("Project sandbox not found or access denied.");
	}
	const parsed = parseK8sContainerId(containerId);
	if (!parsed) {
		throw new Error(
			"Public subdomain forwarding is only supported for Kubernetes sandboxes.",
		);
	}

	const cfg = getPublishConfig();
	const subdomain = normalizeAndValidateSubdomain(
		params.subdomain,
		cfg.baseDomain,
	);
	const hostname = `${subdomain}.${cfg.baseDomain}`;

	const k8sRemoved = await deletePublishedK8sService(
		{
			namespace: parsed.namespace,
			subdomain,
			prjId,
		},
		kubeClient,
	);
	const dnsRemoved = k8sRemoved
		? await deleteCloudflareTunnelCname(cfg, hostname, fetchImpl)
		: false;

	return { hostname, removed: k8sRemoved || dnsRemoved };
}

export async function cleanupPublishedSubdomainsForProject(
	prjId: number,
	deps?: Pick<PublishDeps, "fetchImpl" | "kubeClient">,
): Promise<void> {
	const fetchImpl = deps?.fetchImpl ?? fetch;
	const kubeClient = deps?.kubeClient ?? defaultKubeClient;
	try {
		const cfg = getPublishConfig();
		const { namespace } = getKubeConfig();
		const published = await listPublishedK8sServicesForProject(
			namespace,
			prjId,
			kubeClient,
		);
		for (const item of published) {
			if (!item.subdomain) continue;
			await deletePublishedK8sService(
				{
					namespace,
					subdomain: item.subdomain,
					prjId,
				},
				kubeClient,
			).catch(() => {});
			if (item.hostname) {
				await deleteCloudflareTunnelCname(cfg, item.hostname, fetchImpl).catch(
					() => {},
				);
			}
		}
	} catch {
		// Best-effort cleanup during project deletion
	}
}

export function buildPublishAiTools(
	baseDomain = getPublishBaseDomain(),
): ChatCompletionTool[] {
	return [
		{
			type: "function",
			function: {
				name: "publish_subdomain",
				description: `Expose a web application running inside this project's sandbox on a public HTTPS subdomain at https://<subdomain>.${baseDomain} via Cloudflare Tunnel. Ensure the server inside the sandbox is listening on 0.0.0.0:<port> (e.g. port 8000, 3000, or 5173; never port 8080) before calling this tool.`,
				parameters: {
					type: "object",
					properties: {
						subdomain: {
							type: "string",
							description: `Short lowercase DNS subdomain label (1-40 chars, letters/digits/hyphens), e.g. 'pomodoro' for https://pomodoro.${baseDomain}`,
						},
						port: {
							type: "integer",
							description:
								"TCP port inside the sandbox where the hosted webpage/server is listening on 0.0.0.0 (e.g. 8000, 3000, 5173). Must not be 8080.",
						},
					},
					required: ["subdomain", "port"],
				},
			},
		},
		{
			type: "function",
			function: {
				name: "unpublish_subdomain",
				description: `Remove a previously published https://<subdomain>.${baseDomain} public route for this project.`,
				parameters: {
					type: "object",
					properties: {
						subdomain: {
							type: "string",
							description: "The subdomain label to unpublish, e.g. 'pomodoro'",
						},
					},
					required: ["subdomain"],
				},
			},
		},
	];
}

export const PUBLISH_AI_TOOLS: ChatCompletionTool[] = buildPublishAiTools();

const PLATFORM_TOOL_NAMES = new Set(
	PUBLISH_AI_TOOLS.map((t) => (t.type === "function" ? t.function.name : "")),
);

export function isPlatformTool(name: string): boolean {
	return PLATFORM_TOOL_NAMES.has(name);
}

export async function executePlatformTool(
	name: string,
	args: Record<string, unknown>,
	ctx: { prjId: number; userId: string },
): Promise<string> {
	if (name === "publish_subdomain") {
		const subdomain = String(args.subdomain ?? "");
		const port = Number(args.port);
		const result = await publishSubdomainForProject({
			prjId: ctx.prjId,
			userId: ctx.userId,
			subdomain,
			port,
		});
		return JSON.stringify(result);
	}

	if (name === "unpublish_subdomain") {
		const subdomain = String(args.subdomain ?? "");
		const result = await unpublishSubdomainForProject({
			prjId: ctx.prjId,
			userId: ctx.userId,
			subdomain,
		});
		return JSON.stringify(result);
	}

	throw new Error(`Unknown platform tool: ${name}`);
}
