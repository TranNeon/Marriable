import { createFileRoute } from "@tanstack/react-router";
import { and, eq } from "drizzle-orm";
import type { ChatCompletionMessageParam } from "openai/resources/index.mjs";
import * as z from "zod";
import { llmHistory, project } from "#/db/schema";
import { db } from "#/index";
import { authMiddleware } from "#/lib/authMiddleware.ts";
import {
	executePlatformTool,
	isPlatformTool,
	PUBLISH_AI_TOOLS,
} from "#/lib/cloudflare-publish.server.ts";
import { UNTITLED } from "#/lib/crud/llmHistory";
import { getLlm } from "#/lib/llm.ts";
import { callTool, getMcp_n_Tool } from "#/lib/mcp-client.server.ts";

const AGENT_LOOP = 50;
const KEEP_ALIVE_INTERVAL_MS = 15_000;
const COMPACT_KEEP_RECENT = 12;
const COMPACT_TOOL_CHAR_LIMIT = 400;

const chatInputSchema = z.object({
	historyId: z.coerce.number().int().positive(),
	msg: z.string().trim().min(1, "Message cannot be empty"),
});

interface ToolCallBufferItem {
	id: string;
	name: string;
	arguments: string;
}

type ToolCallsBuffer = Record<number, ToolCallBufferItem>;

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

function jsonError(status: number, error: string, details?: unknown) {
	return new Response(
		JSON.stringify(details ? { error, details } : { error }),
		{
			status,
			headers: { "Content-Type": "application/json" },
		},
	);
}

async function parseChatParams(request: Request) {
	if (request.method === "POST") {
		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return {
				ok: false as const,
				response: jsonError(400, "Invalid JSON body"),
			};
		}
		const parsed = chatInputSchema.safeParse(body);
		if (!parsed.success) {
			return {
				ok: false as const,
				response: jsonError(
					400,
					"Invalid request parameters",
					parsed.error.flatten(),
				),
			};
		}
		return { ok: true as const, data: parsed.data };
	}

	const { searchParams } = new URL(request.url);
	const rawHistoryId = searchParams.get("historyId");
	const rawMsg = searchParams.get("msg");
	const parsed = chatInputSchema.safeParse({
		historyId:
			rawHistoryId === null || rawHistoryId === "" ? undefined : rawHistoryId,
		msg: rawMsg ?? undefined,
	});

	if (!parsed.success) {
		return {
			ok: false as const,
			response: jsonError(
				400,
				"Invalid query parameters",
				parsed.error.flatten(),
			),
		};
	}
	return { ok: true as const, data: parsed.data };
}

async function handleChatRequest({
	request,
	context,
}: {
	request: Request;
	context: { user: { id: string } };
}) {
	const parsedInput = await parseChatParams(request);
	if (!parsedInput.ok) {
		return parsedInput.response;
	}

	const { historyId, msg } = parsedInput.data;
	const userId = context.user.id;

	const rows = await db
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

	const oldHist = rows[0];
	if (!oldHist || !oldHist.content || !oldHist.projectId) {
		return jsonError(404, "History not found or access denied");
	}

	const historyContent: ChatCompletionMessageParam[] = [...oldHist.content];
	historyContent.push({ role: "user", content: msg });

	// Give untitled chats a name from the first user message
	if (oldHist.name === UNTITLED) {
		await db
			.update(llmHistory)
			.set({ name: msg.slice(0, 255) })
			.where(eq(llmHistory.id, historyId));
	}

	const prjId = oldHist.projectId;
	const encoder = new TextEncoder();
	const abortController = new AbortController();

	const onRequestAbort = () => {
		abortController.abort();
	};
	if (request.signal.aborted) {
		abortController.abort();
	} else {
		request.signal.addEventListener("abort", onRequestAbort, { once: true });
	}

	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			let streamClosed = false;
			let dirty = true;

			const safeEnqueue = (payload: string) => {
				if (abortController.signal.aborted || streamClosed) return;
				try {
					controller.enqueue(encoder.encode(payload));
				} catch {
					abortController.abort();
				}
			};

			const persistHistory = async () => {
				if (!dirty) return;
				dirty = false;
				await db
					.update(llmHistory)
					.set({ content: historyContent })
					.where(eq(llmHistory.id, historyId));
			};

			const keepAliveInterval = setInterval(() => {
				safeEnqueue(": keep-alive\n\n");
			}, KEEP_ALIVE_INTERVAL_MS);

			try {
				const llm = getLlm();
				const { client: mcp, openai_tools: mcpTools } = await getMcp_n_Tool(
					prjId,
					userId,
				);
				const tools = [...mcpTools, ...PUBLISH_AI_TOOLS];

				let completed = false;

				for (let i = 0; i < AGENT_LOOP; ++i) {
					if (abortController.signal.aborted) break;

					const toolCallsBuffer: ToolCallsBuffer = {};
					let serverBuffer = "";
					let toolCount = 0;

					const completionStream = await llm.chat.completions.create(
						{
							model: process.env.LLM_MODEL || "deepseek-chat",
							messages: compactMessagesForLlm(historyContent),
							tools,
							stream: true,
						},
						{ signal: abortController.signal },
					);

					for await (const chunk of completionStream) {
						if (abortController.signal.aborted) break;

						const delta = chunk.choices[0]?.delta;
						if (delta?.content) {
							safeEnqueue(`data:${JSON.stringify(delta)}\n\n`);
							serverBuffer += delta.content;
						}

						if (delta?.tool_calls) {
							for (const toolCall of delta.tool_calls) {
								const index = toolCall.index;
								if (!(index in toolCallsBuffer)) {
									toolCount += 1;
									toolCallsBuffer[index] = {
										id: "",
										name: "",
										arguments: "",
									};
								}

								const entry = toolCallsBuffer[index];
								if (toolCall.id && !entry.id) {
									entry.id = toolCall.id;
								}
								if (toolCall.function?.name) {
									entry.name += toolCall.function.name;
								}
								if (toolCall.function?.arguments) {
									entry.arguments += toolCall.function.arguments;
								}
							}
						}
					}

					if (abortController.signal.aborted) break;

					if (!toolCount) {
						historyContent.push({
							role: "assistant",
							content: serverBuffer,
						});
						dirty = true;
						await persistHistory();
						completed = true;
						break;
					}

					const orderedToolCalls = Object.entries(toolCallsBuffer)
						.sort(([a], [b]) => Number(a) - Number(b))
						.map(([, tc], idx) => ({
							id: tc.id || `call_${i}_${idx}`,
							name: tc.name,
							arguments: tc.arguments,
						}));

					historyContent.push({
						role: "assistant",
						content: serverBuffer || null,
						tool_calls: orderedToolCalls.map((tc) => ({
							id: tc.id,
							type: "function" as const,
							function: {
								name: tc.name,
								arguments: tc.arguments,
							},
						})),
					});
					dirty = true;

					// Emit running notifications and execute all tool calls in parallel
					const toolResults = await Promise.all(
						orderedToolCalls.map(async (tc) => {
							safeEnqueue(
								`event: tool\ndata:${JSON.stringify({
									name: tc.name,
									status: "running",
									result: "",
								})}\n\n`,
							);

							let parsedArgs: Record<string, unknown>;
							try {
								const parsed: unknown = JSON.parse(tc.arguments || "{}");
								if (
									typeof parsed !== "object" ||
									parsed === null ||
									Array.isArray(parsed)
								) {
									throw new Error("Tool arguments must be a JSON object");
								}
								parsedArgs = parsed as Record<string, unknown>;
							} catch (parseErr) {
								const errMsg = `[Tool Error] Invalid JSON arguments for "${tc.name}": ${
									parseErr instanceof Error
										? parseErr.message
										: String(parseErr)
								}`;
								safeEnqueue(
									`event: tool\ndata:${JSON.stringify({
										name: tc.name,
										status: "error",
										result: errMsg,
									})}\n\n`,
								);
								return {
									role: "tool" as const,
									tool_call_id: tc.id,
									content: errMsg,
								};
							}

							try {
								const result = isPlatformTool(tc.name)
									? await executePlatformTool(tc.name, parsedArgs, {
											prjId,
											userId,
										})
									: await callTool(mcp, tc.name, parsedArgs);
								const status = result.startsWith("[Tool Error] ")
									? "error"
									: "done";
								safeEnqueue(
									`event: tool\ndata:${JSON.stringify({
										name: tc.name,
										status,
										result,
									})}\n\n`,
								);
								return {
									role: "tool" as const,
									tool_call_id: tc.id,
									content: result,
								};
							} catch (toolErr) {
								const errMsg = `[Tool Error] ${
									toolErr instanceof Error ? toolErr.message : String(toolErr)
								}`;
								safeEnqueue(
									`event: tool\ndata:${JSON.stringify({
										name: tc.name,
										status: "error",
										result: errMsg,
									})}\n\n`,
								);
								return {
									role: "tool" as const,
									tool_call_id: tc.id,
									content: errMsg,
								};
							}
						}),
					);

					for (const toolMsg of toolResults) {
						historyContent.push(toolMsg);
					}
					dirty = true;
					await persistHistory();
				}

				if (!completed && !abortController.signal.aborted) {
					const limitNotice = `\n\n[Reached maximum agent steps (${AGENT_LOOP}) without completing the task.]`;
					safeEnqueue(`data:${JSON.stringify({ content: limitNotice })}\n\n`);
					historyContent.push({
						role: "assistant",
						content: limitNotice.trim(),
					});
					dirty = true;
					await persistHistory();
				}
			} catch (error) {
				if (!abortController.signal.aborted) {
					const message =
						error instanceof Error ? error.message : String(error);
					safeEnqueue(
						`event: error\ndata:${JSON.stringify({ error: message })}\n\n`,
					);
				}
			} finally {
				clearInterval(keepAliveInterval);
				request.signal.removeEventListener("abort", onRequestAbort);

				await persistHistory().catch((err) => {
					console.error("Failed to flush LLM history:", err);
				});

				if (!streamClosed) {
					if (!abortController.signal.aborted) {
						safeEnqueue("event: done\ndata: {}\n\n");
					}
					streamClosed = true;
					try {
						controller.close();
					} catch {
						// Stream already closed or errored
					}
				}
			}
		},
		cancel() {
			abortController.abort();
		},
	});

	return new Response(stream, {
		headers: {
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
			"Content-Type": "text/event-stream",
			"X-Accel-Buffering": "no",
		},
	});
}

export const Route = createFileRoute("/api/sse/chat")({
	server: {
		middleware: [authMiddleware],
		handlers: ({ createHandlers }) =>
			createHandlers({
				GET: handleChatRequest,
				POST: handleChatRequest,
			}),
	},
});
