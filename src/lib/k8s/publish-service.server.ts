import {
	defaultKubeClient,
	type K8sServiceObj,
	KubeApiError,
	type KubeClient,
} from "#/lib/k8s/client.server";
import type { PublishedK8sServiceInfo } from "#/lib/types/sandbox";

export async function upsertPublishedK8sService(
	params: {
		namespace: string;
		subdomain: string;
		hostname: string;
		vmName: string;
		prjId: number;
		targetPort: number;
	},
	client: KubeClient = defaultKubeClient,
): Promise<PublishedK8sServiceInfo> {
	const { namespace, subdomain, hostname, vmName, prjId, targetPort } = params;
	const serviceName = `pub-${subdomain}`;
	const projectIdStr = String(prjId);

	const svcBody = {
		apiVersion: "v1",
		kind: "Service",
		metadata: {
			name: serviceName,
			namespace,
			labels: {
				"app.kubernetes.io/managed-by": "marriable",
				"marriable.dev/published": "true",
				"marriable.dev/subdomain": subdomain,
				"marriable.dev/published-host": hostname,
				"marriable.dev/project-id": projectIdStr,
				"marriable.dev/vm": vmName,
			},
		},
		spec: {
			type: "ClusterIP",
			selector: {
				"marriable.dev/vm": vmName,
			},
			ports: [
				{
					name: "http",
					port: 80,
					targetPort,
				},
			],
		},
	};

	// Attempt atomic creation first to avoid TOCTOU races between concurrent publishes
	try {
		await client.request(
			"POST",
			`/api/v1/namespaces/${namespace}/services`,
			svcBody,
		);
	} catch (err) {
		if (!(err instanceof KubeApiError && err.status === 409)) {
			throw err;
		}

		const existing = await client.request<K8sServiceObj>(
			"GET",
			`/api/v1/namespaces/${namespace}/services/${serviceName}`,
		);
		const ownerProject =
			existing.metadata?.labels?.["marriable.dev/project-id"];
		if (ownerProject !== projectIdStr) {
			throw new Error(
				`Subdomain "${hostname}" is already published by another project. Choose a different subdomain.`,
			);
		}

		await client.request(
			"PATCH",
			`/api/v1/namespaces/${namespace}/services/${serviceName}`,
			{
				metadata: { labels: svcBody.metadata.labels },
				spec: {
					selector: svcBody.spec.selector,
					ports: svcBody.spec.ports,
				},
			},
			"application/merge-patch+json",
		);
	}

	return {
		serviceName,
		subdomain,
		hostname,
		targetPort,
		vmName,
		projectId: projectIdStr,
	};
}

export async function deletePublishedK8sService(
	params: {
		namespace: string;
		subdomain: string;
		prjId: number;
	},
	client: KubeClient = defaultKubeClient,
): Promise<boolean> {
	const { namespace, subdomain, prjId } = params;
	const serviceName = `pub-${subdomain}`;
	const projectIdStr = String(prjId);

	try {
		const existing = await client.request<K8sServiceObj>(
			"GET",
			`/api/v1/namespaces/${namespace}/services/${serviceName}`,
		);
		const ownerProject =
			existing.metadata?.labels?.["marriable.dev/project-id"];
		if (ownerProject && ownerProject !== projectIdStr) {
			throw new Error(
				`Cannot unpublish "${subdomain}": owned by another project.`,
			);
		}
		await client.request(
			"DELETE",
			`/api/v1/namespaces/${namespace}/services/${serviceName}`,
		);
		return true;
	} catch (err) {
		if (err instanceof KubeApiError && err.status === 404) {
			return false;
		}
		throw err;
	}
}

export async function listPublishedK8sServicesForProject(
	namespace: string,
	prjId: number,
	client: KubeClient = defaultKubeClient,
): Promise<PublishedK8sServiceInfo[]> {
	const list = await client.request<{ items?: K8sServiceObj[] }>(
		"GET",
		`/api/v1/namespaces/${namespace}/services?labelSelector=${encodeURIComponent(`marriable.dev/published=true,marriable.dev/project-id=${prjId}`)}`,
	);

	return (list.items ?? []).map((svc) => ({
		serviceName: svc.metadata?.name ?? "",
		subdomain: svc.metadata?.labels?.["marriable.dev/subdomain"] ?? "",
		hostname: svc.metadata?.labels?.["marriable.dev/published-host"] ?? "",
		targetPort: Number(svc.spec?.ports?.[0]?.targetPort ?? 8000),
		vmName: svc.metadata?.labels?.["marriable.dev/vm"] ?? "",
		projectId: svc.metadata?.labels?.["marriable.dev/project-id"] ?? "",
	}));
}
