import { createServerFn } from "@tanstack/react-start";
import type { ChatCompletionMessageParam } from "openai/resources/index.mjs";
import * as z from "zod";
import { authMiddleware } from "#/lib/authMiddleware";
import {
	createHistoryForProject,
	findHistoryForUser,
	listHistoriesForProject,
} from "#/lib/repositories/history.repo";

const ProjectIdSchema = z.object({
	projId: z.int().nonoptional(),
});

const HistoryIdSchema = z.object({
	historyId: z.int().nonoptional(),
});

export const UNTITLED = "New Chat";

function buildDefaultHistory(): ChatCompletionMessageParam[] {
	const publishDomain = (
		process.env.PUBLISH_BASE_DOMAIN?.trim() || "neonesta.me"
	).toLowerCase();

	return [
		{
			role: "system",
			content: `You are an AI assistant with full access to an Ubuntu Linux sandbox.

TOOL ROUTING — follow these rules exactly:
- To run bash/shell commands (npm, npx, git, ls, python3, curl…) → use shell_exec
- To read a file → use file_read
- To write/create a file → use file_write
- To list a directory → use file_list
- To run Python code (data analysis, math, pandas…) → use jupyter_execute
- To publish/forward a hosted webpage to a public HTTPS subdomain on ${publishDomain} → start the web server listening on 0.0.0.0:<port> (e.g. 8000, 3000, or 5173; never port 8080 which is reserved for sandbox services), then call publish_subdomain(subdomain, port). To remove a published route, call unpublish_subdomain(subdomain).
- shell_exec is for BASH. Do NOT pass bash commands to jupyter_execute or any code tool.

As a very interactive agent who is aware that the user is watching you act, include a short sentence saying what you are doing when calling functions, e.g.:
"lemme click the continue button"
"there it is, lemme scroll down further"
"doesn't look good, let's try ..."

Workspace: /home/gem (Ubuntu Linux). Node.js and npm are already installed.`,
		},
	];
}

export const createLlmHistoryFn = createServerFn({ method: "POST" })
	.inputValidator(ProjectIdSchema)
	.middleware([authMiddleware])
	.handler(async ({ data, context }) => {
		const id = await createHistoryForProject(
			data.projId,
			context.user.id,
			UNTITLED,
			buildDefaultHistory(),
		);
		if (id === null) {
			throw new Error("Project not found or access denied");
		}
		return id;
	});

export const getAllLlmHistoryFn = createServerFn({ method: "GET" })
	.inputValidator(ProjectIdSchema)
	.middleware([authMiddleware])
	.handler(async ({ data, context }) => {
		return await listHistoriesForProject(data.projId, context.user.id);
	});

export const getSingleLlmHistoryFn = createServerFn({ method: "GET" })
	.inputValidator(HistoryIdSchema)
	.middleware([authMiddleware])
	.handler(async ({ data, context }) => {
		const row = await findHistoryForUser(data.historyId, context.user.id);
		return row ? [row] : [];
	});
