import { relations } from "drizzle-orm";
import { user } from "./auth-schema";
import { llmHistory, project } from "./schema";

export const userProjectRelations = relations(user, ({ many }) => ({
	hasProject: many(project),
}));

export const projectRelations = relations(project, ({ one, many }) => ({
	owner: one(user, {
		fields: [project.userId],
		references: [user.id],
	}),
	hasLlmHistory: many(llmHistory),
}));

export const llmHistoryRelations = relations(llmHistory, ({ one }) => ({
	parentProject: one(project, {
		fields: [llmHistory.projectId],
		references: [project.id],
	}),
}));
