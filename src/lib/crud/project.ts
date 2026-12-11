import { createServerFn, createServerOnlyFn } from "@tanstack/react-start";
import { and, desc, eq } from "drizzle-orm";
import * as z from "zod";
import { project } from "#/db/schema";
import { db } from "#/index";
import { authMiddleware } from "#/lib/authMiddleware";
import { cleanupPublishedSubdomainsForProject } from "#/lib/cloudflare-publish.server";
import {
	createContainer,
	getContainerAcessURL,
	getContainersStateMap,
	getVmStatus,
	recreateVm,
	restartVm,
	startVm,
	stopAndRemoveContainer,
	stopVm,
	type VmLifecycleInfo,
	type VmState,
} from "../mcp-client.server";

const createProjectSchema = z.object({
	name: z.string().trim().min(1, "Project name is required").max(255),
});

export const createProjectFn = createServerFn({ method: "POST" })
	.inputValidator(createProjectSchema)
	.middleware([authMiddleware])
	.handler(async ({ data, context }) => {
		const container = await createContainer(data.name);
		try {
			const [created] = await db
				.insert(project)
				.values({
					name: data.name,
					userId: context.user.id,
					attachedContainer: container.id,
				})
				.returning({
					id: project.id,
					name: project.name,
				});
			return created;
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
		const rows = await db
			.select({
				id: project.id,
				name: project.name,
				attachedContainer: project.attachedContainer,
			})
			.from(project)
			.where(eq(project.userId, context.user.id))
			.orderBy(desc(project.id));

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
		const containerId = await getAssociatedContainer(data.id, context.user.id);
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

		await db
			.delete(project)
			.where(and(eq(project.id, data.id), eq(project.userId, context.user.id)));

		return "ok";
	});

export const getAssociatedContainer = createServerOnlyFn(
	async (prjId: number, userId?: string): Promise<string | null> => {
		const condition = userId
			? and(eq(project.id, prjId), eq(project.userId, userId))
			: eq(project.id, prjId);
		const result = await db
			.select({ containerId: project.attachedContainer })
			.from(project)
			.where(condition);
		return result[0]?.containerId ?? null;
	},
);

const getContainerAcessURLSchema = z.object({
	projId: z.int(),
});

export const getContainerAcessURLFn = createServerFn({ method: "GET" })
	.middleware([authMiddleware])
	.inputValidator(getContainerAcessURLSchema)
	.handler(async ({ data: { projId }, context }) => {
		return await getContainerAcessURL(projId, context.user.id);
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
		const [row] = await db
			.select({
				id: project.id,
				name: project.name,
				attachedContainer: project.attachedContainer,
			})
			.from(project)
			.where(and(eq(project.id, projId), eq(project.userId, context.user.id)));

		if (!row) {
			throw new Error("Project not found or access denied");
		}

		const { info, newContainerId } = await recreateVm(
			row.id,
			row.name,
			row.attachedContainer,
		);

		await db
			.update(project)
			.set({ attachedContainer: newContainerId })
			.where(and(eq(project.id, row.id), eq(project.userId, context.user.id)));

		return info;
	});
