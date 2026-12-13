import { describe, expect, it } from "vitest";
import {
	consumeSseStream,
	type ParsedSseEvent,
	parseSseEventBlock,
} from "../sse-parser";

function createStreamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	let index = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (index < chunks.length) {
				controller.enqueue(encoder.encode(chunks[index++]));
			} else {
				controller.close();
			}
		},
	});
}

describe("parseSseEventBlock", () => {
	it("parses default delta messages and ignores empty content", () => {
		expect(parseSseEventBlock('data: {"content":"Hello"}')).toEqual({
			type: "delta",
			content: "Hello",
		});
		expect(parseSseEventBlock('data: {"content":""}')).toEqual({
			type: "ignore",
		});
	});

	it("parses default messages containing an error field", () => {
		expect(parseSseEventBlock('data: {"error":"Rate limited"}')).toEqual({
			type: "error",
			error: "Rate limited",
		});
	});

	it("parses tool events with name, toolName, tool_call_id, status, result, and fallbacks", () => {
		expect(
			parseSseEventBlock(
				'event: tool\ndata: {"name":"shell","status":"completed","result":"ok"}',
			),
		).toEqual({
			type: "tool",
			name: "shell",
			status: "completed",
			result: "ok",
		});

		expect(
			parseSseEventBlock('event: tool\ndata: {"toolName":"read_file"}'),
		).toEqual({
			type: "tool",
			name: "read_file",
		});

		expect(
			parseSseEventBlock('event: tool\ndata: {"tool_call_id":"call_42"}'),
		).toEqual({
			type: "tool",
			name: "call_42",
		});

		expect(parseSseEventBlock("event: tool\ndata: not-json")).toEqual({
			type: "tool",
			name: "tool",
		});

		expect(parseSseEventBlock("event: tool")).toEqual({
			type: "tool",
			name: "tool",
		});
	});

	it("parses error events from JSON fields, plain text, or default fallback", () => {
		expect(
			parseSseEventBlock('event: error\ndata: {"error":"Upstream failed"}'),
		).toEqual({
			type: "error",
			error: "Upstream failed",
		});

		expect(
			parseSseEventBlock('event: error\ndata: {"message":"Timeout"}'),
		).toEqual({
			type: "error",
			error: "Timeout",
		});

		expect(
			parseSseEventBlock('event: error\ndata: {"detail":"Invalid input"}'),
		).toEqual({
			type: "error",
			error: "Invalid input",
		});

		expect(parseSseEventBlock("event: error\ndata: Plain text error")).toEqual({
			type: "error",
			error: "Plain text error",
		});

		expect(parseSseEventBlock("event: error")).toEqual({
			type: "error",
			error: "Streaming error occurred.",
		});
	});

	it("parses done events", () => {
		expect(parseSseEventBlock("event: done\ndata: {}")).toEqual({
			type: "done",
		});
		expect(parseSseEventBlock("event: done")).toEqual({
			type: "done",
		});
	});

	it("skips blank lines, comments, and malformed JSON chunks", () => {
		expect(parseSseEventBlock(": keep-alive")).toEqual({ type: "ignore" });
		expect(parseSseEventBlock("\n: ping\n\n")).toEqual({ type: "ignore" });
		expect(parseSseEventBlock("data: {malformed json")).toEqual({
			type: "ignore",
		});
		expect(
			parseSseEventBlock(': comment\r\ndata: {"content":"after comment"}'),
		).toEqual({
			type: "delta",
			content: "after comment",
		});
	});
});

describe("consumeSseStream", () => {
	it("reassembles delta chunks split mid-JSON and mid-\\n\\n boundary", async () => {
		const stream = createStreamFromChunks([
			'data: {"con',
			'tent":"Hello',
			' world"}\n',
			'\ndata: {"content":"!"}\n\n',
		]);

		const events: ParsedSseEvent[] = [];
		const status = await consumeSseStream(stream, (ev) => events.push(ev));

		expect(status).toBe("eof");
		expect(events).toEqual([
			{ type: "delta", content: "Hello world" },
			{ type: "delta", content: "!" },
		]);
	});

	it("handles CRLF framing (including split \\r\\n) and ignores : keep-alive comments", async () => {
		const stream = createStreamFromChunks([
			": keep-alive\r\n\r",
			'\ndata: {"content":"first"}\r\n\r\n',
			": heartbeat\r\n\r\n",
			'data: {"content":"second"}\r\n\r\n',
		]);

		const events: ParsedSseEvent[] = [];
		const status = await consumeSseStream(stream, (ev) => events.push(ev));

		expect(status).toBe("eof");
		expect(events).toEqual([
			{ type: "delta", content: "first" },
			{ type: "delta", content: "second" },
		]);
	});

	it("handles tool events and stops reading early on event: done", async () => {
		const encoder = new TextEncoder();
		const chunks = [
			'event: tool\ndata: {"name":"run_cmd","status":"running"}\n\n',
			'data: {"content":"Done!"}\n\n',
			"event: done\ndata: {}\n\n",
			'data: {"content":"should never be read"}\n\n',
		];
		let pulls = 0;

		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pulls < chunks.length) {
					controller.enqueue(encoder.encode(chunks[pulls++]));
				} else {
					controller.close();
				}
			},
		});

		const events: ParsedSseEvent[] = [];
		const status = await consumeSseStream(stream, (ev) => events.push(ev));

		expect(status).toBe("done");
		expect(pulls).toBe(3);
		expect(events).toEqual([
			{ type: "tool", name: "run_cmd", status: "running" },
			{ type: "delta", content: "Done!" },
			{ type: "done" },
		]);
	});

	it("handles JSON and plain-text error events and stops early", async () => {
		const jsonErrStream = createStreamFromChunks([
			'data: {"content":"partial"}\n\n',
			'event: error\ndata: {"detail":"Model overloaded"}\n\n',
			'data: {"content":"after error"}\n\n',
		]);

		const jsonEvents: ParsedSseEvent[] = [];
		const jsonStatus = await consumeSseStream(jsonErrStream, (ev) =>
			jsonEvents.push(ev),
		);

		expect(jsonStatus).toBe("error");
		expect(jsonEvents).toEqual([
			{ type: "delta", content: "partial" },
			{ type: "error", error: "Model overloaded" },
		]);

		const plainErrStream = createStreamFromChunks([
			"event: error\ndata: connection lost\n\n",
		]);
		const plainEvents: ParsedSseEvent[] = [];
		const plainStatus = await consumeSseStream(plainErrStream, (ev) =>
			plainEvents.push(ev),
		);

		expect(plainStatus).toBe("error");
		expect(plainEvents).toEqual([{ type: "error", error: "connection lost" }]);
	});

	it("flushes trailing buffered event without final \\n\\n at EOF", async () => {
		const stream = createStreamFromChunks([
			'data: {"content":"first"}\n\n',
			'data: {"content":"trailing"}',
		]);

		const events: ParsedSseEvent[] = [];
		const status = await consumeSseStream(stream, (ev) => events.push(ev));

		expect(status).toBe("eof");
		expect(events).toEqual([
			{ type: "delta", content: "first" },
			{ type: "delta", content: "trailing" },
		]);
	});

	it("gracefully ignores malformed JSON events without aborting the stream", async () => {
		const stream = createStreamFromChunks([
			"data: {not valid json\n\n",
			'data: {"content":"recovered"}\n\n',
			"data: [1, 2, 3]\n\n",
			"event: done\n\n",
		]);

		const events: ParsedSseEvent[] = [];
		const status = await consumeSseStream(stream, (ev) => events.push(ev));

		expect(status).toBe("done");
		expect(events).toEqual([
			{ type: "delta", content: "recovered" },
			{ type: "done" },
		]);
	});
});
