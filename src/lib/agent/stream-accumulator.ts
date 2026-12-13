export interface AccumulatedToolCall {
	id: string;
	name: string;
	arguments: string;
}

export interface StreamDelta {
	content?: string | null;
	tool_calls?: Array<{
		index: number;
		id?: string;
		function?: {
			name?: string;
			arguments?: string;
		};
	}>;
}

export interface TurnAccumulator {
	pushDelta: (delta: StreamDelta | undefined) => string | null;
	finalize: () => { text: string; toolCalls: AccumulatedToolCall[] };
}

export function createTurnAccumulator(stepIndex: number): TurnAccumulator {
	const toolCallsBuffer: Record<number, AccumulatedToolCall> = {};
	let text = "";

	return {
		pushDelta(delta: StreamDelta | undefined): string | null {
			if (!delta) return null;

			if (delta.tool_calls) {
				for (const toolCall of delta.tool_calls) {
					const index = toolCall.index;
					if (!(index in toolCallsBuffer)) {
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

			if (delta.content) {
				text += delta.content;
				return delta.content;
			}

			return null;
		},

		finalize(): { text: string; toolCalls: AccumulatedToolCall[] } {
			const toolCalls = Object.entries(toolCallsBuffer)
				.sort(([a], [b]) => Number(a) - Number(b))
				.map(([, tc], idx) => ({
					id: tc.id || `call_${stepIndex}_${idx}`,
					name: tc.name,
					arguments: tc.arguments,
				}));

			return { text, toolCalls };
		},
	};
}
