import { createServerFn } from "@tanstack/react-start";
import * as z from "zod";
import { authMiddleware } from "#/lib/authMiddleware";
import { cleanupPublishedSubdomainsForProject } from "#/lib/cloudflare-publish.server";
import {
	deleteProjectForUser,
	findContainerIdForProject,
	findProjectByIdForUser,
	insertProject,
	listProjectsForUser,
	updateProjectContainer,
} from "#/lib/repositories/project.repo";
import { invalidateOwnershipCacheForProject } from "#/lib/sandbox/ownership-cache.server";
import {
	createContainer,
	getContainersStateMap,
	getVmStatus,
	recreateVm,
	restartVm,
	startVm,
	stopAndRemoveContainer,
	stopVm,
} from "#/lib/sandbox/service.server";
import type { VmLifecycleInfo, VmState } from "#/lib/types/sandbox";

const createProjectSchema = z.object({
	name: z.string().trim().min(1, "Project name is required").max(255),
});

export const createProjectFn = createServerFn({ method: "POST" })
	.inputValidator(createProjectSchema)
	.middleware([authMiddleware])
	.handler(async ({ data, context }) => {
		const container = await createContainer(data.name, undefined, {
			waitForReady: false,
		});
		try {
			return await insertProject({
				name: data.name,
				userId: context.user.id,
				attachedContainer: container.id,
			});
		} catch (err) {
			try {
				await stopAndRemoveContainer(container.id);
			} catch {
				// Best-effort cleanup so the original DB error is preserved
			}
			throw err;
		}
	});

export const getProjectsFn = createServerFn({ method: "GET" })
	.middleware([authMiddleware])
	.handler(async ({ context }) => {
		const rows = await listProjectsForUser(context.user.id);
		const stateMap = await getContainersStateMap(
			rows.map((r) => r.attachedContainer),
		);

		return rows.map((r) => ({
			id: r.id,
			name: r.name,
			vmState: (stateMap.get(r.attachedContainer) ?? "missing") as VmState,
		}));
	});

const delProjectSchema = z.object({
	id: z.int().nonoptional(),
});

export const delProjectFn = createServerFn({ method: "POST" })
	.middleware([authMiddleware])
	.inputValidator(delProjectSchema)
	.handler(async ({ data, context }) => {
		const containerId = await findContainerIdForProject(
			data.id,
			context.user.id,
		);
		if (!containerId) {
			throw new Error("Project not found or access denied");
		}

		await cleanupPublishedSubdomainsForProject(data.id);

		try {
			await stopAndRemoveContainer(containerId, data.id);
		} catch (err: unknown) {
			const statusCode =
				typeof err === "object" && err !== null && "statusCode" in err
					? (err as { statusCode?: number }).statusCode
					: undefined;
			if (statusCode !== 404) {
				throw err instanceof Error
					? err
					: new Error("Failed to remove project container");
			}
		}

		invalidateOwnershipCacheForProject(data.id);
		await deleteProjectForUser(data.id, context.user.id);

		return "ok";
	});

const vmProjectSchema = z.object({
	projId: z.int(),
});

export const getVmStatusFn = createServerFn({ method: "GET" })
	.middleware([authMiddleware])
	.inputValidator(vmProjectSchema)
	.handler(async ({ data: { projId }, context }): Promise<VmLifecycleInfo> => {
		return await getVmStatus(projId, context.user.id);
	});

export const startVmFn = createServerFn({ method: "POST" })
	.middleware([authMiddleware])
	.inputValidator(vmProjectSchema)
	.handler(async ({ data: { projId }, context }): Promise<VmLifecycleInfo> => {
		return await startVm(projId, context.user.id);
	});

export const stopVmFn = createServerFn({ method: "POST" })
	.middleware([authMiddleware])
	.inputValidator(vmProjectSchema)
	.handler(async ({ data: { projId }, context }): Promise<VmLifecycleInfo> => {
		return await stopVm(projId, context.user.id);
	});

export const restartVmFn = createServerFn({ method: "POST" })
	.middleware([authMiddleware])
	.inputValidator(vmProjectSchema)
	.handler(async ({ data: { projId }, context }): Promise<VmLifecycleInfo> => {
		return await restartVm(projId, context.user.id);
	});

export const recreateVmFn = createServerFn({ method: "POST" })
	.middleware([authMiddleware])
	.inputValidator(vmProjectSchema)
	.handler(async ({ data: { projId }, context }): Promise<VmLifecycleInfo> => {
		const row = await findProjectByIdForUser(projId, context.user.id);
		if (!row) {
			throw new Error("Project not found or access denied");
		}

		const { info, newContainerId } = await recreateVm(
			row.id,
			row.name,
			row.attachedContainer,
			context.user.id,
		);

		await updateProjectContainer(row.id, context.user.id, newContainerId);

		return info;
	});
