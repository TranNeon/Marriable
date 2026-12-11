#!/usr/bin/env node
/**
 * Safe Kubernetes & Cloudflare DNS cleanup utility for Marriable (`pnpm k8s:cleanup`).
 *
 * Modes:
 *   Default (`pnpm k8s:cleanup`):
 *     Removes all Marriable sandbox VM Deployments/Services and published subdomain
 *     Services (`-l app.kubernetes.io/managed-by=marriable`) plus their managed
 *     Cloudflare DNS CNAME records, keeping `sandbox-gateway`, RBAC, and the
 *     namespace intact for new projects.
 *
 *   Full teardown (`pnpm k8s:cleanup -- --all`):
 *     Also removes `sandbox-gateway`, `cloudflared-publish`, RBAC, Secrets,
 *     ConfigMaps, and deletes the entire `marriable-sandboxes` namespace.
 *
 *   Dry-run (`pnpm k8s:cleanup -- --dry-run` or `--all --dry-run`):
 *     Lists every resource and Cloudflare DNS record that would be deleted
 *     without making any modifications.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function loadDotEnv(filePath) {
	if (!fs.existsSync(filePath)) return;
	for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
		const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
		if (m && process.env[m[1]] === undefined) {
			process.env[m[1]] = m[2].trim();
		}
	}
}

function parseArgs(argv) {
	const opts = {
		sshHost: process.env.KUBE_BOOTSTRAP_SSH || "",
		context: process.env.KUBE_CONTEXT || "",
		namespace: process.env.KUBE_NAMESPACE || "marriable-sandboxes",
		all: false,
		dryRun: false,
		skipDns: false,
	};

	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--ssh" && argv[i + 1]) opts.sshHost = argv[++i];
		else if (a === "--context" && argv[i + 1]) opts.context = argv[++i];
		else if (a === "--namespace" && argv[i + 1]) opts.namespace = argv[++i];
		else if (a === "--all") opts.all = true;
		else if (a === "--dry-run") opts.dryRun = true;
		else if (a === "--skip-dns") opts.skipDns = true;
		else if (a === "--help" || a === "-h") {
			console.log(`Usage: pnpm k8s:cleanup -- [options]
  --ssh <host>       Run kubectl over SSH (e.g. --ssh master)
  --context <name>   Local kubectl context name
  --namespace <ns>   Target namespace (default: marriable-sandboxes)
  --all              Full teardown: also delete gateway, cloudflared, RBAC, and namespace
  --dry-run          Preview resources & DNS records to delete without modifying anything
  --skip-dns         Do not delete Cloudflare DNS CNAME records`);
			process.exit(0);
		}
	}
	return opts;
}

function runKubectl(opts, args, { allowFailure = false } = {}) {
	const fullArgs = opts.context ? ["--context", opts.context, ...args] : args;
	let res;
	if (opts.sshHost) {
		const quoted = fullArgs
			.map((a) => `'${String(a).replace(/'/g, "'\\''")}'`)
			.join(" ");
		res = spawnSync(
			"ssh",
			["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", opts.sshHost, `kubectl ${quoted}`],
			{ encoding: "utf8", windowsHide: true },
		);
	} else {
		res = spawnSync("kubectl", fullArgs, { encoding: "utf8", windowsHide: true });
	}

	if (res.status !== 0 && !allowFailure) {
		throw new Error(
			`kubectl ${args.join(" ")} failed (exit ${res.status}): ${(res.stderr || res.stdout || "").trim()}`,
		);
	}
	return {
		ok: res.status === 0,
		stdout: (res.stdout || "").trim(),
		stderr: (res.stderr || "").trim(),
	};
}

async function cleanupCloudflareDns(opts) {
	const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
	const zoneId = process.env.CLOUDFLARE_ZONE_ID?.trim();
	const tunnelId = process.env.CLOUDFLARE_TUNNEL_ID?.trim();
	if (!token || !zoneId || !tunnelId) {
		console.log("[k8s:cleanup] Skipping Cloudflare DNS cleanup (CLOUDFLARE_* env vars not set).");
		return;
	}

	const expectedTarget = `${tunnelId}.cfargotunnel.com`;
	const res = await fetch(
		`https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records?type=CNAME&per_page=100`,
		{ headers: { Authorization: `Bearer ${token}` } },
	);
	const body = await res.json();
	if (!res.ok || !body.success) {
		console.warn("[k8s:cleanup] Warning: failed to list Cloudflare DNS records.");
		return;
	}

	const managed = (body.result || []).filter((r) => r.content === expectedTarget);
	if (managed.length === 0) {
		console.log("[k8s:cleanup] No Marriable-managed Cloudflare DNS CNAMEs found.");
		return;
	}

	for (const rec of managed) {
		if (opts.dryRun) {
			console.log(`[dry-run] Would delete Cloudflare DNS CNAME: ${rec.name} -> ${rec.content}`);
		} else {
			const del = await fetch(
				`https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records/${rec.id}`,
				{
					method: "DELETE",
					headers: { Authorization: `Bearer ${token}` },
				},
			);
			console.log(
				`[k8s:cleanup] Deleted Cloudflare DNS CNAME ${rec.name} (HTTP ${del.status})`,
			);
		}
	}
}

async function main() {
	loadDotEnv(path.resolve(process.cwd(), ".env"));
	const opts = parseArgs(process.argv.slice(2));
	const targetLabel = opts.sshHost
		? `ssh://${opts.sshHost}`
		: opts.context || "current kubectl context";

	console.log(`[k8s:cleanup] Target cluster : ${targetLabel}`);
	console.log(`[k8s:cleanup] Namespace      : ${opts.namespace}`);
	console.log(`[k8s:cleanup] Mode           : ${opts.all ? "FULL TEARDOWN (--all)" : "Sandboxes & published routes only"}${opts.dryRun ? " [DRY-RUN]" : ""}`);

	// 1. Check namespace exists
	const nsCheck = runKubectl(opts, ["get", "namespace", opts.namespace], {
		allowFailure: true,
	});
	if (!nsCheck.ok) {
		console.log(`[k8s:cleanup] Namespace "${opts.namespace}" does not exist. Nothing in K8s to clean.`);
	} else {
		// Inspect what managed workloads currently exist
		const managedList = runKubectl(
			opts,
			[
				"-n",
				opts.namespace,
				"get",
				"deployments,services,pvc",
				"-l",
				"app.kubernetes.io/managed-by=marriable",
				"-o",
				"name",
			],
			{ allowFailure: true },
		);
		const managedItems = managedList.stdout ? managedList.stdout.split(/\r?\n/).filter(Boolean) : [];
		console.log(
			`[k8s:cleanup] Found ${managedItems.length} managed sandbox/published K8s resource(s):`,
			managedItems.length ? managedItems.join(", ") : "(none)",
		);

		if (opts.dryRun) {
			if (opts.all) {
				const allList = runKubectl(
					opts,
					["-n", opts.namespace, "get", "deployments,services,pvc,configmaps,secrets,sa,roles,rolebindings", "-o", "name"],
					{ allowFailure: true },
				);
				console.log(`[dry-run] Would delete namespace "${opts.namespace}" containing:\n${allList.stdout}`);
			} else if (managedItems.length > 0) {
				console.log(`[dry-run] Would delete: ${managedItems.join(", ")}`);
			}
		} else if (opts.all) {
			const delNs = runKubectl(opts, [
				"delete",
				"namespace",
				opts.namespace,
				"--ignore-not-found=true",
				"--wait=true",
			]);
			console.log(delNs.stdout || `[k8s:cleanup] Deleted namespace "${opts.namespace}".`);
		} else if (managedItems.length > 0) {
			const delManaged = runKubectl(opts, [
				"-n",
				opts.namespace,
				"delete",
				"deployments,services,pvc",
				"-l",
				"app.kubernetes.io/managed-by=marriable",
				"--ignore-not-found=true",
			]);
			console.log(delManaged.stdout);
		}
	}

	// 2. Clean up Marriable-managed Cloudflare DNS CNAME records (pointing strictly to CLOUDFLARE_TUNNEL_ID)
	if (!opts.skipDns) {
		await cleanupCloudflareDns(opts);
	}

	console.log(`[k8s:cleanup] Done${opts.dryRun ? " (dry-run, no changes made)" : ""}.`);
}

main().catch((err) => {
	console.error("[k8s:cleanup] ERROR:", err instanceof Error ? err.message : err);
	process.exit(1);
});
