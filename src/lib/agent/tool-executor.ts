import type { ChatCompletionToolMessageParam } from "openai/resources/index.mjs";
import type { AccumulatedToolCall } from "./stream-accumulator";

export const TOOL_ABORTED_MESSAGE = "[Tool Error] Aborted by user";

export interface ToolExecutionEvent {
	name: string;
	status: "running" | "done" | "error";
	result: string;
}

export type ToolRunner = (
	name: string,
	args: Record<string, unknown>,
	signal: AbortSignal,
) => Promise<string>;

export function parseToolArguments(
	name: string,
	rawArgs: string,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
	try {
		const parsed: unknown = JSON.parse(rawArgs || "{}");
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			throw new Error("Tool arguments must be a JSON object");
		}
		return { ok: true, args: parsed as Record<string, unknown> };
	} catch (parseErr) {
		const errMsg = `[Tool Error] Invalid JSON arguments for "${name}": ${
			parseErr instanceof Error ? parseErr.message : String(parseErr)
		}`;
		return { ok: false, error: errMsg };
	}
}

function raceWithAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
	if (signal.aborted) {
		promise.catch(() => {});
		return Promise.resolve({ aborted: true });
	}

	return new Promise((resolve, reject) => {
		const onAbort = () => {
			promise.catch(() => {});
			resolve({ aborted: true });
		};

		signal.addEventListener("abort", onAbort, { once: true });

		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve({ aborted: false, value });
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				if (signal.aborted) {
					resolve({ aborted: true });
				} else {
					reject(err);
				}
			},
		);
	});
}

export async function executeToolCalls(
	toolCalls: AccumulatedToolCall[],
	deps: {
		runTool: ToolRunner;
		signal: AbortSignal;
		onEvent?: (event: ToolExecutionEvent) => void;
	},
): Promise<ChatCompletionToolMessageParam[]> {
	return Promise.all(
		toolCalls.map(async (tc): Promise<ChatCompletionToolMessageParam> => {
			if (deps.signal.aborted) {
				deps.onEvent?.({
					name: tc.name,
					status: "error",
					result: TOOL_ABORTED_MESSAGE,
				});
				return {
					role: "tool",
					tool_call_id: tc.id,
					content: TOOL_ABORTED_MESSAGE,
				};
			}

			deps.onEvent?.({
				name: tc.name,
				status: "running",
				result: "",
			});

			const parsed = parseToolArguments(tc.name, tc.arguments);
			if (!parsed.ok) {
				deps.onEvent?.({
					name: tc.name,
					status: "error",
					result: parsed.error,
				});
				return {
					role: "tool",
					tool_call_id: tc.id,
					content: parsed.error,
				};
			}

			try {
				const outcome = await raceWithAbort(
					deps.runTool(tc.name, parsed.args, deps.signal),
					deps.signal,
				);

				if (outcome.aborted) {
					deps.onEvent?.({
						name: tc.name,
						status: "error",
						result: TOOL_ABORTED_MESSAGE,
					});
					return {
						role: "tool",
						tool_call_id: tc.id,
						content: TOOL_ABORTED_MESSAGE,
					};
				}

				const result = outcome.value;
				const status = result.startsWith("[Tool Error] ") ? "error" : "done";
				deps.onEvent?.({
					name: tc.name,
					status,
					result,
				});
				return {
					role: "tool",
					tool_call_id: tc.id,
					content: result,
				};
			} catch (toolErr) {
				const errMsg = deps.signal.aborted
					? TOOL_ABORTED_MESSAGE
					: `[Tool Error] ${
							toolErr instanceof Error ? toolErr.message : String(toolErr)
						}`;
				deps.onEvent?.({
					name: tc.name,
					status: "error",
					result: errMsg,
				});
				return {
					role: "tool",
					tool_call_id: tc.id,
					content: errMsg,
				};
			}
		}),
	);
}
