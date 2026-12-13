export type ParsedSseEvent =
	| { type: "delta"; content: string }
	| { type: "tool"; name: string; status?: string; result?: string }
	| { type: "error"; error: string }
	| { type: "done" }
	| { type: "ignore" };

function parseJsonObject(raw: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed === "object" && parsed !== null) {
			return parsed as Record<string, unknown>;
		}
		return null;
	} catch {
		return null;
	}
}

export function parseSseEventBlock(rawEvent: string): ParsedSseEvent {
	let eventType = "message";
	const dataLines: string[] = [];

	for (const line of rawEvent.replace(/\r\n/g, "\n").split("\n")) {
		if (!line || line.startsWith(":")) continue;
		if (line.startsWith("event:")) {
			eventType = line.slice(6).trim();
		} else if (line.startsWith("data:")) {
			dataLines.push(line.slice(5).replace(/^ /, ""));
		}
	}

	const dataStr = dataLines.join("\n");

	if (eventType === "done") {
		return { type: "done" };
	}

	if (eventType === "error") {
		let errMessage = "Streaming error occurred.";
		if (dataStr) {
			const parsed = parseJsonObject(dataStr);
			const candidate = parsed?.error || parsed?.message || parsed?.detail;
			errMessage =
				typeof candidate === "string" && candidate.length > 0
					? candidate
					: dataStr;
		}
		return { type: "error", error: errMessage };
	}

	if (eventType === "tool") {
		if (dataStr) {
			const parsed = parseJsonObject(dataStr);
			if (parsed) {
				const rawName = parsed.name || parsed.toolName || parsed.tool_call_id;
				const name =
					typeof rawName === "string" && rawName.length > 0 ? rawName : "tool";
				const status =
					typeof parsed.status === "string" ? parsed.status : undefined;
				const result =
					typeof parsed.result === "string" ? parsed.result : undefined;
				return {
					type: "tool",
					name,
					...(status !== undefined ? { status } : {}),
					...(result !== undefined ? { result } : {}),
				};
			}
		}
		return { type: "tool", name: "tool" };
	}

	if (dataStr) {
		const parsed = parseJsonObject(dataStr);
		if (parsed) {
			if (typeof parsed.content === "string" && parsed.content.length > 0) {
				return { type: "delta", content: parsed.content };
			}
			if (typeof parsed.error === "string") {
				return { type: "error", error: parsed.error };
			}
		}
	}

	return { type: "ignore" };
}

export async function consumeSseStream(
	stream: ReadableStream<Uint8Array>,
	onEvent: (ev: ParsedSseEvent) => void,
): Promise<"done" | "error" | "eof"> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";

	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) {
				buffer = (buffer + decoder.decode()).replace(/\r\n/g, "\n");
				if (buffer.trim()) {
					for (const rawEvent of buffer.split("\n\n")) {
						if (!rawEvent.trim()) continue;
						const parsed = parseSseEventBlock(rawEvent);
						if (parsed.type === "ignore") continue;
						onEvent(parsed);
						if (parsed.type === "done" || parsed.type === "error") {
							return parsed.type;
						}
					}
				}
				return "eof";
			}

			buffer = (buffer + decoder.decode(value, { stream: true })).replace(
				/\r\n/g,
				"\n",
			);
			const events = buffer.split("\n\n");
			buffer = events.pop() ?? "";

			for (const rawEvent of events) {
				if (!rawEvent.trim()) continue;
				const parsed = parseSseEventBlock(rawEvent);
				if (parsed.type === "ignore") continue;
				onEvent(parsed);
				if (parsed.type === "done" || parsed.type === "error") {
					await reader.cancel().catch(() => {});
					return parsed.type;
				}
			}
		}
	} finally {
		reader.releaseLock();
	}
}
