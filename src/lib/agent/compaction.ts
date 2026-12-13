import type { ChatCompletionMessageParam } from "openai/resources/index.mjs";

export const COMPACT_KEEP_RECENT = 12;
export const COMPACT_TOOL_CHAR_LIMIT = 400;

export function compactMessagesForLlm(
	messages: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] {
	const recentStart = Math.max(0, messages.length - COMPACT_KEEP_RECENT);

	return messages.map((message, index) => {
		if (index === 0 || message.role === "system" || index >= recentStart) {
			return message;
		}

		if (
			message.role === "tool" &&
			typeof message.content === "string" &&
			message.content.length > COMPACT_TOOL_CHAR_LIMIT
		) {
			const compacted =
				message.content.slice(0, 180) +
				`\n...[compacted ${message.content.length} chars]...\n` +
				message.content.slice(-120);
			return {
				...message,
				content: compacted,
			};
		}

		return message;
	});
}
