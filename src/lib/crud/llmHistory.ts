import { createServerFn } from "@tanstack/react-start";
import { and, eq } from "drizzle-orm";
import type { ChatCompletionMessageParam } from "openai/resources/index.mjs";
import * as z from "zod";
import { llmHistory, project } from "#/db/schema";
import { db } from "#/index";
import { authMiddleware } from "../authMiddleware";

const ProjectId = z.object({
	projId: z.int().nonoptional(),
});

const DefaultHistory: ChatCompletionMessageParam[] = [
	{
		role: "system",
		content: `You are an AI assistant with full access to an Ubuntu Linux sandbox.

TOOL ROUTING — follow these rules exactly:
- To run bash/shell commands (npm, npx, git, ls, python3, curl…) → use shell_exec
- To read a file → use file_read
- To write/create a file → use file_write
- To list a directory → use file_list
- To run Python code (data analysis, math, pandas…) → use jupyter_execute
- To publish/forward a hosted webpage to a public HTTPS subdomain on neonesta.me → start the web server listening on 0.0.0.0:<port> (e.g. 8000, 3000, or 5173; never port 8080 which is reserved for sandbox services), then call publish_subdomain(subdomain, port). To remove a published route, call unpublish_subdomain(subdomain).
- shell_exec is for BASH. Do NOT pass bash commands to jupyter_execute or any code tool.

As a very interactive agent who aware that user is watching you act, include a short sentence saying when calling function
"lemme click the continue button"
"there it is, lemme scroll down further"
"doensn't look good , let's try ..."

Workspace: /home/gem (Ubuntu Linux). Node.js and npm are already installed.`,
	},
];
export const UNTITLED = "New Chat";

export const createLlmHistoryFn = createServerFn({ method: "GET" })
	.inputValidator(ProjectId)
	.middleware([authMiddleware])
	.handler(async ({ data, context }) => {
		const owned = await db
			.select({ id: project.id })
			.from(project)
			.where(
				and(eq(project.id, data.projId), eq(project.userId, context.user.id)),
			)
			.limit(1);

		if (owned.length === 0) {
			throw new Error("Project not found or access denied");
		}

		const result = await db
			.insert(llmHistory)
			.values({
				projectId: data.projId,
				content: DefaultHistory,
				name: UNTITLED,
			})
			.returning();
		return result[0].id;
	});

export const getAllLlmHistoryFn = createServerFn({ method: "GET" })
	.inputValidator(ProjectId)
	.middleware([authMiddleware])
	.handler(async ({ data, context }) => {
		return await db
			.select({
				id: llmHistory.id,
				name: llmHistory.name,
				projectId: llmHistory.projectId,
				content: llmHistory.content,
			})
			.from(llmHistory)
			.innerJoin(project, eq(llmHistory.projectId, project.id))
			.where(
				and(
					eq(llmHistory.projectId, data.projId),
					eq(project.userId, context.user.id),
				),
			);
	});

const ProjectIdUndHistory = z.object({
	historyId: z.int().nonoptional(),
});

export const getSingleLlmHistoryFn = createServerFn({ method: "GET" })
	.inputValidator(ProjectIdUndHistory)
	.middleware([authMiddleware])
	.handler(async ({ data, context }) => {
		return await db
			.select({
				id: llmHistory.id,
				name: llmHistory.name,
				projectId: llmHistory.projectId,
				content: llmHistory.content,
			})
			.from(llmHistory)
			.innerJoin(project, eq(llmHistory.projectId, project.id))
			.where(
				and(
					eq(llmHistory.id, data.historyId),
					eq(project.userId, context.user.id),
				),
			)
			.limit(1);
	});

export const historyUndMsg = z.object({
	historyId: z.int().nonoptional(),
	msg: z.string(),
});
