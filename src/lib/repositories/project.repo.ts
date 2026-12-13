import { and, desc, eq } from "drizzle-orm";
import { project } from "#/db/schema";
import { db } from "#/index";

export interface ProjectRow {
	id: number;
	name: string;
	attachedContainer: string;
}

export async function findProjectByIdForUser(
	prjId: number,
	userId: string,
): Promise<ProjectRow | null> {
	const [row] = await db
		.select({
			id: project.id,
			name: project.name,
			attachedContainer: project.attachedContainer,
		})
		.from(project)
		.where(and(eq(project.id, prjId), eq(project.userId, userId)))
		.limit(1);
	return row ?? null;
}

export async function findContainerIdForProject(
	prjId: number,
	userId?: string,
): Promise<string | null> {
	const condition = userId
		? and(eq(project.id, prjId), eq(project.userId, userId))
		: eq(project.id, prjId);
	const [row] = await db
		.select({ containerId: project.attachedContainer })
		.from(project)
		.where(condition)
		.limit(1);
	return row?.containerId ?? null;
}

export async function listProjectsForUser(
	userId: string,
): Promise<ProjectRow[]> {
	return await db
		.select({
			id: project.id,
			name: project.name,
			attachedContainer: project.attachedContainer,
		})
		.from(project)
		.where(eq(project.userId, userId))
		.orderBy(desc(project.id));
}

export async function insertProject(values: {
	name: string;
	userId: string;
	attachedContainer: string;
}): Promise<{ id: number; name: string }> {
	const [created] = await db.insert(project).values(values).returning({
		id: project.id,
		name: project.name,
	});
	return created;
}

export async function updateProjectContainer(
	prjId: number,
	userId: string,
	containerId: string,
): Promise<void> {
	await db
		.update(project)
		.set({ attachedContainer: containerId })
		.where(and(eq(project.id, prjId), eq(project.userId, userId)));
}

export async function deleteProjectForUser(
	prjId: number,
	userId: string,
): Promise<void> {
	await db
		.delete(project)
		.where(and(eq(project.id, prjId), eq(project.userId, userId)));
}
