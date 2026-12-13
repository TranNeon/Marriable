import { and, eq } from "drizzle-orm";
import type { ChatCompletionMessageParam } from "openai/resources/index.mjs";
import { llmHistory, project } from "#/db/schema";
import { db } from "#/index";

export interface LlmHistorySummary {
	id: number;
	name: string | null;
	projectId: number | null;
}

export interface LlmHistoryRow {
	id: number;
	name: string | null;
	projectId: number | null;
	content: ChatCompletionMessageParam[] | null;
}

export async function findHistoryForUser(
	historyId: number,
	userId: string,
): Promise<LlmHistoryRow | null> {
	const [row] = await db
		.select({
			id: llmHistory.id,
			name: llmHistory.name,
			projectId: llmHistory.projectId,
			content: llmHistory.content,
		})
		.from(llmHistory)
		.innerJoin(project, eq(llmHistory.projectId, project.id))
		.where(and(eq(llmHistory.id, historyId), eq(project.userId, userId)))
		.limit(1);
	return row ?? null;
}

export async function listHistoriesForProject(
	prjId: number,
	userId: string,
): Promise<LlmHistorySummary[]> {
	return await db
		.select({
			id: llmHistory.id,
			name: llmHistory.name,
			projectId: llmHistory.projectId,
		})
		.from(llmHistory)
		.innerJoin(project, eq(llmHistory.projectId, project.id))
		.where(and(eq(llmHistory.projectId, prjId), eq(project.userId, userId)))
		.orderBy(llmHistory.id);
}

export async function createHistoryForProject(
	prjId: number,
	userId: string,
	name: string,
	initialContent: ChatCompletionMessageParam[],
): Promise<number | null> {
	const [owned] = await db
		.select({ id: project.id })
		.from(project)
		.where(and(eq(project.id, prjId), eq(project.userId, userId)))
		.limit(1);

	if (!owned) {
		return null;
	}

	const [created] = await db
		.insert(llmHistory)
		.values({
			projectId: prjId,
			content: initialContent,
			name,
		})
		.returning({ id: llmHistory.id });

	return created?.id ?? null;
}

export async function updateHistoryName(
	historyId: number,
	name: string,
): Promise<void> {
	await db.update(llmHistory).set({ name }).where(eq(llmHistory.id, historyId));
}

export async function updateHistoryContent(
	historyId: number,
	content: ChatCompletionMessageParam[],
): Promise<void> {
	await db
		.update(llmHistory)
		.set({ content })
		.where(eq(llmHistory.id, historyId));
}
