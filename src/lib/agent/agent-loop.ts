import type { ChatCompletionMessageParam } from "openai/resources/index.mjs";
import { compactMessagesForLlm } from "./compaction";
import { createTurnAccumulator, type StreamDelta } from "./stream-accumulator";
import {
	executeToolCalls,
	type ToolExecutionEvent,
	type ToolRunner,
} from "./tool-executor";

export const DEFAULT_MAX_STEPS = 50;

export type AgentEvent =
	| { type: "delta"; content: string }
	| {
			type: "tool";
			name: string;
			status: "running" | "done" | "error";
			result: string;
	  }
	| { type: "persist"; messages: ChatCompletionMessageParam[] }
	| { type: "error"; error: string }
	| { type: "done" };

export interface AgentLoopDeps {
	streamCompletion: (
		messages: ChatCompletionMessageParam[],
		signal: AbortSignal,
	) => Promise<AsyncIterable<{ choices: Array<{ delta?: StreamDelta }> }>>;
	runTool: ToolRunner;
	signal: AbortSignal;
	maxSteps?: number;
}

function createAsyncEventQueue<T>() {
	const items: T[] = [];
	const waiters: Array<(result: IteratorResult<T>) => void> = [];
	let closed = false;

	return {
		push(item: T) {
			if (closed) return;
			const waiter = waiters.shift();
			if (waiter) {
				waiter({ value: item, done: false });
			} else {
				items.push(item);
			}
		},
		close() {
			if (closed) return;
			closed = true;
			while (waiters.length > 0) {
				const waiter = waiters.shift();
				waiter?.({ value: undefined as never, done: true });
			}
		},
		[Symbol.asyncIterator](): AsyncIterator<T> {
			return {
				next(): Promise<IteratorResult<T>> {
					if (items.length > 0) {
						return Promise.resolve({
							value: items.shift() as T,
							done: false,
						});
					}
					if (closed) {
						return Promise.resolve({
							value: undefined as never,
							done: true,
						});
					}
					return new Promise<IteratorResult<T>>((resolve) => {
						waiters.push(resolve);
					});
				},
			};
		},
	};
}

export async function* runAgentLoop(
	initialHistory: ChatCompletionMessageParam[],
	deps: AgentLoopDeps,
): AsyncGenerator<AgentEvent> {
	const maxSteps = deps.maxSteps ?? DEFAULT_MAX_STEPS;
	const messages: ChatCompletionMessageParam[] = [...initialHistory];
	let completed = false;
	let errored = false;

	for (let step = 0; step < maxSteps; ++step) {
		if (deps.signal.aborted) break;

		const accumulator = createTurnAccumulator(step);

		try {
			const completionStream = await deps.streamCompletion(
				compactMessagesForLlm(messages),
				deps.signal,
			);

			for await (const chunk of completionStream) {
				if (deps.signal.aborted) break;

				const delta = chunk.choices[0]?.delta;
				const textDelta = accumulator.pushDelta(delta);
				if (textDelta) {
					yield { type: "delta", content: textDelta };
					if (deps.signal.aborted) break;
				}
			}
		} catch (error) {
			if (!deps.signal.aborted) {
				errored = true;
				yield {
					type: "error",
					error: error instanceof Error ? error.message : String(error),
				};
				break;
			}
		}

		const { text, toolCalls } = accumulator.finalize();

		if (deps.signal.aborted) {
			if (text.length > 0) {
				messages.push({
					role: "assistant",
					content: text,
				});
				yield { type: "persist", messages: [...messages] };
			}
			break;
		}

		if (toolCalls.length === 0) {
			messages.push({
				role: "assistant",
				content: text,
			});
			yield { type: "persist", messages: [...messages] };
			completed = true;
			break;
		}

		messages.push({
			role: "assistant",
			content: text || null,
			tool_calls: toolCalls.map((tc) => ({
				id: tc.id,
				type: "function" as const,
				function: {
					name: tc.name,
					arguments: tc.arguments,
				},
			})),
		});

		const toolEventQueue = createAsyncEventQueue<ToolExecutionEvent>();
		const toolResultsPromise = executeToolCalls(toolCalls, {
			runTool: deps.runTool,
			signal: deps.signal,
			onEvent: (event) => {
				toolEventQueue.push(event);
			},
		}).finally(() => {
			toolEventQueue.close();
		});

		for await (const toolEvent of toolEventQueue) {
			yield {
				type: "tool",
				name: toolEvent.name,
				status: toolEvent.status,
				result: toolEvent.result,
			};
		}

		const toolMessages = await toolResultsPromise;
		messages.push(...toolMessages);
		yield { type: "persist", messages: [...messages] };

		if (deps.signal.aborted) {
			break;
		}
	}

	if (!completed && !errored && !deps.signal.aborted) {
		const limitNotice = `\n\n[Reached maximum agent steps (${maxSteps}) without completing the task.]`;
		yield { type: "delta", content: limitNotice };
		messages.push({
			role: "assistant",
			content: limitNotice.trim(),
		});
		yield { type: "persist", messages: [...messages] };
	}

	if (!deps.signal.aborted) {
		yield { type: "done" };
	}
}
