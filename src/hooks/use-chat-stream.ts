import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
	createLlmHistoryFn,
	getAllLlmHistoryFn,
	getSingleLlmHistoryFn,
} from "#/lib/crud/llmHistory";
import { consumeSseStream, type ParsedSseEvent } from "#/lib/sse-parser";

export function useChatStream(prjId: string) {
	const queryClient = useQueryClient();
	const getAllLlmHistory = useServerFn(getAllLlmHistoryFn);
	const getSingleLlmHistory = useServerFn(getSingleLlmHistoryFn);
	const createLlmHistory = useServerFn(createLlmHistoryFn);

	const [selectedHistory, setSelectedHistory] = useState<string>("");
	const [inputMsg, setInputMsg] = useState<string>("");
	const [streamingResponse, setStreamingResponse] = useState<string>("");
	const [optimisticUserMsg, setOptimisticUserMsg] = useState<string | null>(
		null,
	);
	const [isStreaming, setIsStreaming] = useState<boolean>(false);
	const [toolActivity, setToolActivity] = useState<string | null>(null);
	const [streamError, setStreamError] = useState<string | null>(null);

	const abortControllerRef = useRef<AbortController | null>(null);

	const { data: histories } = useQuery({
		queryKey: ["histories", prjId],
		queryFn: async () => {
			return await getAllLlmHistory({
				data: { projId: Number(prjId) },
			});
		},
	});

	// Auto-select the most recent history when histories loads and none is selected
	useEffect(() => {
		if (!selectedHistory && histories && histories.length > 0) {
			const mostRecent = histories.reduce(
				(latest, current) => (current.id > latest.id ? current : latest),
				histories[0],
			);
			setSelectedHistory(String(mostRecent.id));
		}
	}, [histories, selectedHistory]);

	// Abort active stream on unmount
	useEffect(() => {
		return () => {
			abortControllerRef.current?.abort();
			abortControllerRef.current = null;
		};
	}, []);

	const selectSession = (nextHistoryId: string) => {
		abortControllerRef.current?.abort();
		abortControllerRef.current = null;
		setIsStreaming(false);
		setStreamingResponse("");
		setOptimisticUserMsg(null);
		setToolActivity(null);
		setStreamError(null);
		setSelectedHistory(nextHistoryId);
	};

	const parsedHistoryId = Number(selectedHistory);
	const isValidHistory =
		Boolean(selectedHistory) && !Number.isNaN(parsedHistoryId);

	const {
		data: loadedHistory,
		isLoading,
		isError: isHistoryError,
		error: historyError,
	} = useQuery({
		queryKey: ["loadedHistory", prjId, selectedHistory],
		queryFn: () =>
			getSingleLlmHistory({ data: { historyId: parsedHistoryId } }),
		enabled: isValidHistory,
	});

	const createChatMutation = useMutation({
		mutationFn: () =>
			createLlmHistory({
				data: {
					projId: Number(prjId),
				},
			}),
		onSuccess: (createdSessionId) => {
			queryClient.invalidateQueries({
				queryKey: ["histories", prjId],
			});
			selectSession(String(createdSessionId));
		},
		onError: (err) => {
			const message =
				err instanceof Error ? err.message : "Failed to create chat";
			toast.error(message);
		},
	});

	const stopStream = () => {
		abortControllerRef.current?.abort();
		setIsStreaming(false);
		setToolActivity(null);
	};

	const handleStreamEvent = (event: ParsedSseEvent) => {
		switch (event.type) {
			case "delta":
				setToolActivity(null);
				setStreamingResponse((prev) => prev + event.content);
				break;
			case "tool":
				setToolActivity(
					event.name && event.name !== "tool"
						? `Tool executed: ${event.name}`
						: "Executing tool...",
				);
				break;
			case "error":
				setStreamError(event.error);
				toast.error(event.error);
				break;
			case "done":
			case "ignore":
				break;
		}
	};

	const sendMessage = async (msgText: string) => {
		const trimmed = msgText.trim();
		if (!trimmed) return;
		if (!isValidHistory) {
			toast.error("Please select or start a chat session first.");
			return;
		}

		abortControllerRef.current?.abort();
		const controller = new AbortController();
		abortControllerRef.current = controller;

		setStreamError(null);
		setToolActivity(null);
		setStreamingResponse("");
		setOptimisticUserMsg(trimmed);
		setInputMsg("");
		setIsStreaming(true);

		try {
			const response = await fetch("/api/sse/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ msg: trimmed, historyId: parsedHistoryId }),
				signal: controller.signal,
			});

			if (!response.ok) {
				const errText = await response.text().catch(() => "");
				throw new Error(errText || `Chat request failed (${response.status})`);
			}

			if (!response.body) {
				throw new Error("Response stream is unavailable.");
			}

			await consumeSseStream(response.body, handleStreamEvent);

			if (!controller.signal.aborted) {
				await queryClient.invalidateQueries({
					queryKey: ["loadedHistory", prjId, selectedHistory],
				});
				queryClient.invalidateQueries({
					queryKey: ["histories", prjId],
				});
			}
		} catch (err) {
			if (err instanceof DOMException && err.name === "AbortError") {
				await queryClient.invalidateQueries({
					queryKey: ["loadedHistory", prjId, selectedHistory],
				});
			} else if (!controller.signal.aborted) {
				const errMsg =
					err instanceof Error ? err.message : "Failed to stream response.";
				setStreamError(errMsg);
				toast.error(errMsg);
			}
		} finally {
			if (abortControllerRef.current === controller) {
				abortControllerRef.current = null;
				setIsStreaming(false);
				setStreamingResponse("");
				setOptimisticUserMsg(null);
				setToolActivity(null);
			}
		}
	};

	const messages = (loadedHistory?.[0]?.content ?? []).filter(
		(msg) => msg.role !== "system" && msg.role !== "tool",
	);

	return {
		histories,
		selectedHistory,
		selectSession,
		isValidHistory,
		messages,
		isLoading,
		isHistoryError,
		historyError,
		inputMsg,
		setInputMsg,
		streamingResponse,
		optimisticUserMsg,
		isStreaming,
		toolActivity,
		streamError,
		dismissStreamError: () => setStreamError(null),
		createChatMutation,
		sendMessage,
		stopStream,
	};
}
