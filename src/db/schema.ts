import {
	index,
	integer,
	jsonb,
	pgTable,
	text,
	varchar,
} from "drizzle-orm/pg-core";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { user } from "./auth-schema";

export const project = pgTable(
	"project",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		name: varchar({ length: 255 }).notNull(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		attachedContainer: text().notNull(),
	},
	(table) => [index("project_userId_idx").on(table.userId)],
);

export const llmHistory = pgTable(
	"llm_history",
	{
		id: integer().primaryKey().generatedAlwaysAsIdentity(),
		name: varchar({ length: 255 }),
		projectId: integer().references(() => project.id, { onDelete: "cascade" }),
		content: jsonb().$type<ChatCompletionMessageParam[]>(),
	},
	(table) => [index("llm_history_projectId_idx").on(table.projectId)],
);
