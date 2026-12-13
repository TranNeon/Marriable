import { createFileRoute } from "@tanstack/react-router";
import { pool } from "#/index";
import { checkK8sClusterHealth } from "#/lib/k8s/vm-lifecycle.server";
import { getSandboxProvider } from "#/lib/sandbox/service.server";

export const Route = createFileRoute("/api/health")({
	server: {
		handlers: {
			GET: async () => {
				let dbOk = false;
				let dbError: string | undefined;
				try {
					await pool.query("SELECT 1");
					dbOk = true;
				} catch (err) {
					dbError = err instanceof Error ? err.message : "Database unreachable";
				}

				const provider = getSandboxProvider();
				const k8s =
					provider === "kubernetes" ? await checkK8sClusterHealth() : undefined;
				const ok = dbOk && (provider !== "kubernetes" || Boolean(k8s?.ok));

				return new Response(
					JSON.stringify({
						ok,
						database: dbOk ? { ok: true } : { ok: false, error: dbError },
						sandboxProvider: provider,
						...(k8s ? { kubernetes: k8s } : {}),
					}),
					{
						status: ok ? 200 : 503,
						headers: { "Content-Type": "application/json" },
					},
				);
			},
		},
	},
});
