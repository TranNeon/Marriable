import type { ChatCompletionMessageParam } from "openai/resources/index.mjs";
import { describe, expect, it, vi } from "vitest";
import { type AgentEvent, runAgentLoop } from "#/lib/agent/agent-loop";
import { compactMessagesForLlm } from "#/lib/agent/compaction";
import { acquireHistoryLock, isHistoryLocked } from "#/lib/agent/history-lock";
import {
	createTurnAccumulator,
	type StreamDelta,
} from "#/lib/agent/stream-accumulator";
import {
	parseToolArguments,
	TOOL_ABORTED_MESSAGE,
} from "#/lib/agent/tool-executor";

type MockChunk = { choices: Array<{ delta?: StreamDelta }> };

function streamFromDeltas(deltas: StreamDelta[]): AsyncIterable<MockChunk> {
	return {
		async *[Symbol.asyncIterator]() {
			for (const delta of deltas) {
				yield { choices: [{ delta }] };
			}
		},
	};
}

function createDeferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("compactMessagesForLlm", () => {
	it("preserves system messages, index 0, recent 12 messages, and short/non-tool messages while compacting old long tool outputs", () => {
		const longHead = "HEAD_MARKER_".padEnd(180, "h");
		const longMid = "M".repeat(300);
		const longTail = "TAIL_MARKER_".padStart(120, "t");
		const longToolOutput = `${longHead}${longMid}${longTail}`;

		const messages: ChatCompletionMessageParam[] = [
			{ role: "system", content: "System instructions ".repeat(40) },
			{ role: "user", content: "Old user prompt ".repeat(40) },
			{ role: "assistant", content: "Old assistant message ".repeat(40) },
			{
				role: "tool",
				tool_call_id: "call_old_long",
				content: longToolOutput,
			},
			{
				role: "tool",
				tool_call_id: "call_old_short",
				content: "short tool output",
			},
		];

		for (let i = 0; i < 11; i++) {
			messages.push({ role: "user", content: `recent-${i}` });
		}
		messages.push({
			role: "tool",
			tool_call_id: "call_recent_long",
			content: longToolOutput,
		});

		const compacted = compactMessagesForLlm(messages);
		expect(compacted).toHaveLength(messages.length);
		expect(compacted[0].content).toBe(messages[0].content);
		expect(compacted[1].content).toBe(messages[1].content);
		expect(compacted[2].content).toBe(messages[2].content);

		const oldTool = compacted[3];
		expect(typeof oldTool.content).toBe("string");
		expect(oldTool.content).toBe(
			`${longHead}\n...[compacted ${longToolOutput.length} chars]...\n${longTail}`,
		);
		// Original message object is untouched
		expect(messages[3].content).toBe(longToolOutput);

		expect(compacted[4].content).toBe("short tool output");
		expect(compacted[compacted.length - 1].content).toBe(longToolOutput);
	});
});

describe("createTurnAccumulator", () => {
	it("accumulates fragmented tool calls, sorts out-of-order indices, and assigns fallback IDs", () => {
		const acc = createTurnAccumulator(3);

		expect(acc.pushDelta(undefined)).toBeNull();
		expect(acc.pushDelta({ content: "" })).toBeNull();
		expect(acc.pushDelta({ content: null })).toBeNull();
		expect(acc.pushDelta({ content: "Thinking... " })).toBe("Thinking... ");

		// Index 2 arrives before index 0 and has no ID -> should get fallback call_3_1 after sorting
		expect(
			acc.pushDelta({
				tool_calls: [
					{
						index: 2,
						function: { name: "write_", arguments: '{"path":' },
					},
				],
			}),
		).toBeNull();

		// Index 0 arrives later with an explicit ID
		acc.pushDelta({
			tool_calls: [
				{
					index: 0,
					id: "call_explicit_0",
					function: { name: "read", arguments: '{"file":' },
				},
			],
		});

		// Fragmented continuations for both tool calls
		acc.pushDelta({
			content: "done.",
			tool_calls: [
				{
					index: 2,
					function: { name: "file", arguments: '"a.ts"}' },
				},
				{
					index: 0,
					id: "ignored_second_id",
					function: { name: "_file", arguments: '"b.ts"}' },
				},
			],
		});

		const result = acc.finalize();
		expect(result.text).toBe("Thinking... done.");
		expect(result.toolCalls).toEqual([
			{
				id: "call_explicit_0",
				name: "read_file",
				arguments: '{"file":"b.ts"}',
			},
			{
				id: "call_3_1",
				name: "write_file",
				arguments: '{"path":"a.ts"}',
			},
		]);
	});
});

describe("parseToolArguments", () => {
	it("accepts valid JSON objects and defaults empty string to {}", () => {
		expect(parseToolArguments("run", '{"cmd":"ls","depth":2}')).toEqual({
			ok: true,
			args: { cmd: "ls", depth: 2 },
		});
		expect(parseToolArguments("noop", "")).toEqual({
			ok: true,
			args: {},
		});
	});

	it("rejects malformed JSON, arrays, null, and primitives", () => {
		const malformed = parseToolArguments("edit", "{not valid json");
		expect(malformed.ok).toBe(false);
		if (!malformed.ok) {
			expect(malformed.error).toContain(
				'[Tool Error] Invalid JSON arguments for "edit":',
			);
		}

		for (const raw of ["[]", "[1,2]", "null", '"hello"', "42", "true"]) {
			const rejected = parseToolArguments("check", raw);
			expect(rejected.ok).toBe(false);
			if (!rejected.ok) {
				expect(rejected.error).toBe(
					'[Tool Error] Invalid JSON arguments for "check": Tool arguments must be a JSON object',
				);
			}
		}
	});
});

describe("runAgentLoop", () => {
	it("handles a single-turn text reply with delta, persist, and done", async () => {
		const initialHistory: ChatCompletionMessageParam[] = [
			{ role: "system", content: "You are helpful." },
			{ role: "user", content: "Say hi" },
		];
		const controller = new AbortController();
		const runTool = vi.fn();

		const events: AgentEvent[] = [];
		for await (const event of runAgentLoop(initialHistory, {
			streamCompletion: async () =>
				streamFromDeltas([{ content: "Hello" }, { content: " world!" }]),
			runTool,
			signal: controller.signal,
		})) {
			events.push(event);
		}

		expect(runTool).not.toHaveBeenCalled();
		expect(initialHistory).toHaveLength(2);
		expect(events).toEqual([
			{ type: "delta", content: "Hello" },
			{ type: "delta", content: " world!" },
			{
				type: "persist",
				messages: [
					{ role: "system", content: "You are helpful." },
					{ role: "user", content: "Say hi" },
					{ role: "assistant", content: "Hello world!" },
				],
			},
			{ type: "done" },
		]);
	});

	it("runs parallel tool calls with live streaming events and feeds results into turn 2", async () => {
		const controller = new AbortController();
		const slowDeferred = createDeferred<string>();
		const fastDeferred = createDeferred<string>();

		const startedTools: string[] = [];
		const turnInputs: ChatCompletionMessageParam[][] = [];

		const streamCompletion = vi.fn(
			async (messages: ChatCompletionMessageParam[]) => {
				turnInputs.push(messages);
				if (turnInputs.length === 1) {
					return streamFromDeltas([
						{ content: "Checking files..." },
						{
							tool_calls: [
								{
									index: 0,
									id: "call_slow",
									function: { name: "slow_tool", arguments: '{"id":1}' },
								},
								{
									index: 1,
									id: "call_fast",
									function: { name: "fast_tool", arguments: '{"id":2}' },
								},
							],
						},
					]);
				}
				return streamFromDeltas([{ content: "All done!" }]);
			},
		);

		const runTool = vi.fn(
			async (name: string, _args: Record<string, unknown>) => {
				startedTools.push(name);
				if (name === "slow_tool") return slowDeferred.promise;
				return fastDeferred.promise;
			},
		);

		const generator = runAgentLoop([{ role: "user", content: "Check both" }], {
			streamCompletion,
			runTool,
			signal: controller.signal,
		});

		// Delta from turn 1
		expect((await generator.next()).value).toEqual({
			type: "delta",
			content: "Checking files...",
		});

		// Both running events arrive live BEFORE either tool resolves
		expect((await generator.next()).value).toEqual({
			type: "tool",
			name: "slow_tool",
			status: "running",
			result: "",
		});
		expect((await generator.next()).value).toEqual({
			type: "tool",
			name: "fast_tool",
			status: "running",
			result: "",
		});
		expect(startedTools).toEqual(["slow_tool", "fast_tool"]);

		// Resolve fast_tool first; its done event must yield immediately while slow_tool is still pending
		fastDeferred.resolve("fast-ok");
		expect((await generator.next()).value).toEqual({
			type: "tool",
			name: "fast_tool",
			status: "done",
			result: "fast-ok",
		});

		// Now resolve slow_tool
		slowDeferred.resolve("slow-ok");
		expect((await generator.next()).value).toEqual({
			type: "tool",
			name: "slow_tool",
			status: "done",
			result: "slow-ok",
		});

		const remaining: AgentEvent[] = [];
		for await (const event of generator) {
			remaining.push(event);
		}

		// Turn 1 persist + Turn 2 delta + Turn 2 persist + done
		expect(remaining[0]).toEqual({
			type: "persist",
			messages: [
				{ role: "user", content: "Check both" },
				{
					role: "assistant",
					content: "Checking files...",
					tool_calls: [
						{
							id: "call_slow",
							type: "function",
							function: { name: "slow_tool", arguments: '{"id":1}' },
						},
						{
							id: "call_fast",
							type: "function",
							function: { name: "fast_tool", arguments: '{"id":2}' },
						},
					],
				},
				{ role: "tool", tool_call_id: "call_slow", content: "slow-ok" },
				{ role: "tool", tool_call_id: "call_fast", content: "fast-ok" },
			],
		});
		expect(remaining[1]).toEqual({ type: "delta", content: "All done!" });
		expect(remaining[2]).toEqual({
			type: "persist",
			messages: [
				{ role: "user", content: "Check both" },
				{
					role: "assistant",
					content: "Checking files...",
					tool_calls: [
						{
							id: "call_slow",
							type: "function",
							function: { name: "slow_tool", arguments: '{"id":1}' },
						},
						{
							id: "call_fast",
							type: "function",
							function: { name: "fast_tool", arguments: '{"id":2}' },
						},
					],
				},
				{ role: "tool", tool_call_id: "call_slow", content: "slow-ok" },
				{ role: "tool", tool_call_id: "call_fast", content: "fast-ok" },
				{ role: "assistant", content: "All done!" },
			],
		});
		expect(remaining[3]).toEqual({ type: "done" });

		// Turn 2 received the tool outputs in its messages input
		expect(turnInputs).toHaveLength(2);
		expect(turnInputs[1].filter((m) => m.role === "tool")).toEqual([
			{ role: "tool", tool_call_id: "call_slow", content: "slow-ok" },
			{ role: "tool", tool_call_id: "call_fast", content: "fast-ok" },
		]);
	});

	it("returns [Tool Error] to LLM for malformed tool JSON without crashing", async () => {
		const controller = new AbortController();
		const runTool = vi.fn();
		let turn = 0;
		let turn2Messages: ChatCompletionMessageParam[] = [];

		const events: AgentEvent[] = [];
		for await (const event of runAgentLoop(
			[{ role: "user", content: "Run bad json" }],
			{
				streamCompletion: async (messages) => {
					turn += 1;
					if (turn === 1) {
						return streamFromDeltas([
							{
								tool_calls: [
									{
										index: 0,
										id: "call_bad",
										function: { name: "write_file", arguments: "{broken" },
									},
								],
							},
						]);
					}
					turn2Messages = messages;
					return streamFromDeltas([{ content: "Recovered!" }]);
				},
				runTool,
				signal: controller.signal,
			},
		)) {
			events.push(event);
		}

		expect(runTool).not.toHaveBeenCalled();
		const toolErrorEvent = events.find(
			(e) => e.type === "tool" && e.status === "error",
		);
		expect(toolErrorEvent).toBeDefined();
		if (toolErrorEvent?.type === "tool") {
			expect(toolErrorEvent.result).toContain(
				'[Tool Error] Invalid JSON arguments for "write_file":',
			);
		}

		const toolMsgToLlm = turn2Messages.find((m) => m.role === "tool");
		expect(toolMsgToLlm).toBeDefined();
		if (toolMsgToLlm?.role === "tool") {
			expect(toolMsgToLlm.tool_call_id).toBe("call_bad");
			expect(toolMsgToLlm.content).toContain(
				'[Tool Error] Invalid JSON arguments for "write_file":',
			);
		}
		expect(events[events.length - 1]).toEqual({ type: "done" });
	});

	it("pairs every assistant tool_call with a role:tool message in persist when aborted mid-tool", async () => {
		const controller = new AbortController();
		const hangingTool = createDeferred<string>();
		const completedTool = createDeferred<string>();

		const events: AgentEvent[] = [];
		const generator = runAgentLoop([{ role: "user", content: "Run tools" }], {
			streamCompletion: async () =>
				streamFromDeltas([
					{
						tool_calls: [
							{
								index: 0,
								id: "call_done_first",
								function: { name: "quick_tool", arguments: "{}" },
							},
							{
								index: 1,
								id: "call_hung",
								function: { name: "hanging_tool", arguments: "{}" },
							},
						],
					},
				]),
			runTool: async (name) => {
				if (name === "quick_tool") return completedTool.promise;
				// Deliberately ignores AbortSignal to verify executeToolCalls still resolves cleanly
				return hangingTool.promise;
			},
			signal: controller.signal,
		});

		// Consume the two "running" events
		events.push((await generator.next()).value as AgentEvent);
		events.push((await generator.next()).value as AgentEvent);

		// Let first tool complete, then abort while second tool is still hanging
		completedTool.resolve("quick-result");
		events.push((await generator.next()).value as AgentEvent);

		controller.abort();

		for await (const event of generator) {
			events.push(event);
		}

		// Must NOT emit done on abort
		expect(events.some((e) => e.type === "done")).toBe(false);

		const persistEvents = events.filter((e) => e.type === "persist");
		expect(persistEvents).toHaveLength(1);
		const persisted = persistEvents[0].messages;

		const assistantMsg = persisted.find((m) => m.role === "assistant");
		expect(assistantMsg).toBeDefined();
		const toolCallIds =
			assistantMsg?.role === "assistant" && assistantMsg.tool_calls
				? assistantMsg.tool_calls.map((tc) => tc.id)
				: [];
		expect(toolCallIds).toEqual(["call_done_first", "call_hung"]);

		const toolReplies = persisted.filter((m) => m.role === "tool");
		expect(toolReplies).toEqual([
			{
				role: "tool",
				tool_call_id: "call_done_first",
				content: "quick-result",
			},
			{
				role: "tool",
				tool_call_id: "call_hung",
				content: TOOL_ABORTED_MESSAGE,
			},
		]);
	});

	it("preserves partial assistant text in persist when aborted mid-text-stream", async () => {
		const controller = new AbortController();
		const events: AgentEvent[] = [];

		for await (const event of runAgentLoop(
			[{ role: "user", content: "Write a story" }],
			{
				streamCompletion: async () => ({
					async *[Symbol.asyncIterator]() {
						yield { choices: [{ delta: { content: "Once upon " } }] };
						yield { choices: [{ delta: { content: "a time" } }] };
						controller.abort();
						throw new DOMException("Aborted", "AbortError");
					},
				}),
				runTool: vi.fn(),
				signal: controller.signal,
			},
		)) {
			events.push(event);
		}

		expect(events).toEqual([
			{ type: "delta", content: "Once upon " },
			{ type: "delta", content: "a time" },
			{
				type: "persist",
				messages: [
					{ role: "user", content: "Write a story" },
					{ role: "assistant", content: "Once upon a time" },
				],
			},
		]);
	});

	it("emits maxSteps limit notice and persists it when loop does not complete", async () => {
		const controller = new AbortController();
		let stepCount = 0;

		const events: AgentEvent[] = [];
		for await (const event of runAgentLoop(
			[{ role: "user", content: "Keep looping" }],
			{
				maxSteps: 2,
				streamCompletion: async () => {
					stepCount += 1;
					return streamFromDeltas([
						{
							tool_calls: [
								{
									index: 0,
									id: `call_step_${stepCount}`,
									function: { name: "ping", arguments: "{}" },
								},
							],
						},
					]);
				},
				runTool: async () => "pong",
				signal: controller.signal,
			},
		)) {
			events.push(event);
		}

		expect(stepCount).toBe(2);

		const limitDelta = events.find(
			(e) =>
				e.type === "delta" &&
				e.content.includes("Reached maximum agent steps (2)"),
		);
		expect(limitDelta).toBeDefined();

		const lastPersist = [...events].reverse().find((e) => e.type === "persist");
		expect(lastPersist).toBeDefined();
		if (lastPersist?.type === "persist") {
			const lastMessage = lastPersist.messages[lastPersist.messages.length - 1];
			expect(lastMessage).toEqual({
				role: "assistant",
				content:
					"[Reached maximum agent steps (2) without completing the task.]",
			});
		}

		expect(events[events.length - 1]).toEqual({ type: "done" });
	});

	it("emits an error event without a limit notice when streamCompletion throws", async () => {
		const controller = new AbortController();
		const events: AgentEvent[] = [];

		for await (const event of runAgentLoop(
			[{ role: "user", content: "Fail" }],
			{
				streamCompletion: async () => {
					throw new Error("Upstream rate limit");
				},
				runTool: vi.fn(),
				signal: controller.signal,
			},
		)) {
			events.push(event);
		}

		expect(events).toEqual([
			{ type: "error", error: "Upstream rate limit" },
			{ type: "done" },
		]);
	});
});

describe("acquireHistoryLock", () => {
	it("prevents concurrent runs on the same historyId, releases cleanly, and keeps release idempotent", () => {
		const historyId = 9001;
		const otherHistoryId = 9002;

		expect(isHistoryLocked(historyId)).toBe(false);

		const releaseFirst = acquireHistoryLock(historyId);
		expect(releaseFirst).not.toBeNull();
		expect(isHistoryLocked(historyId)).toBe(true);

		// Concurrent attempt on same historyId fails
		expect(acquireHistoryLock(historyId)).toBeNull();

		// Different historyId can still be locked independently
		const releaseOther = acquireHistoryLock(otherHistoryId);
		expect(releaseOther).not.toBeNull();
		expect(isHistoryLocked(otherHistoryId)).toBe(true);

		// Releasing frees the lock
		releaseFirst?.();
		expect(isHistoryLocked(historyId)).toBe(false);

		// Re-acquiring succeeds
		const releaseSecond = acquireHistoryLock(historyId);
		expect(releaseSecond).not.toBeNull();
		expect(isHistoryLocked(historyId)).toBe(true);

		// Calling the first release again is a no-op and must NOT release the second holder's lock
		releaseFirst?.();
		expect(isHistoryLocked(historyId)).toBe(true);

		// Cleanup
		releaseSecond?.();
		releaseOther?.();
		expect(isHistoryLocked(historyId)).toBe(false);
		expect(isHistoryLocked(otherHistoryId)).toBe(false);
	});
});
