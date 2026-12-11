import {
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
	AlertCircle,
	ArrowLeft,
	ExternalLink,
	HardDrive,
	Loader2,
	Play,
	Power,
	RefreshCw,
	RotateCw,
	Server,
	Square,
	Wrench,
} from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { toast } from "sonner";
import HoverSelect from "#/components/hover-select";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import {
	ResizableHandle,
	ResizablePanel,
	ResizablePanelGroup,
} from "#/components/ui/resizable";
import {
	createLlmHistoryFn,
	getAllLlmHistoryFn,
	getSingleLlmHistoryFn,
} from "#/lib/crud/llmHistory.ts";
import {
	getVmStatusFn,
	recreateVmFn,
	restartVmFn,
	startVmFn,
	stopVmFn,
} from "#/lib/crud/project";
import { cn } from "#/lib/utils";

export const Route = createFileRoute("/projects/$prjId")({
	component: RouteComponent,
});

const REMARK_PLUGINS = [remarkGfm];

function formatMessageContent(content: unknown): string {
	if (typeof content === "string") return content || "<no reply>";
	if (Array.isArray(content)) {
		const text = content
			.map((part) => {
				if (typeof part === "string") return part;
				if (part && typeof part === "object" && "text" in part) {
					return String((part as { text?: unknown }).text ?? "");
				}
				return "";
			})
			.join("");
		return text || "<no reply>";
	}
	return content?.toString() || "<no reply>";
}

interface MessageBubbleProps {
	senderRole: string;
	content: string;
}

const MessageBubble = memo(function MessageBubble({
	senderRole,
	content,
}: MessageBubbleProps) {
	const isUser = senderRole === "user";
	return (
		<li
			className={cn(
				"m-3 rounded-lg p-4 text-sm",
				isUser ? "ml-12 bg-amber-200" : "mr-12 bg-amber-100",
			)}
		>
			<strong className="mb-1 block text-xs font-semibold uppercase tracking-wide opacity-70">
				{senderRole}:
			</strong>
			<Markdown remarkPlugins={REMARK_PLUGINS}>{content}</Markdown>
		</li>
	);
});

function Chat(props: { prjId: string; queryClient: QueryClient }) {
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
	const chatScrollRef = useRef<HTMLOListElement | null>(null);

	const { data: histories } = useQuery({
		queryKey: ["histories", props.prjId],
		queryFn: async () => {
			return await getAllLlmHistory({
				data: { projId: Number(props.prjId) },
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
		queryKey: ["loadedHistory", props.prjId, selectedHistory],
		queryFn: () =>
			getSingleLlmHistory({ data: { historyId: parsedHistoryId } }),
		enabled: isValidHistory,
	});

	const createChatMutation = useMutation({
		mutationFn: () =>
			createLlmHistory({
				data: {
					projId: Number(props.prjId),
				},
			}),
		onSuccess: (createdSessionId) => {
			props.queryClient.invalidateQueries({
				queryKey: ["histories", props.prjId],
			});
			selectSession(String(createdSessionId));
		},
		onError: (err) => {
			const message =
				err instanceof Error ? err.message : "Failed to create chat";
			toast.error(message);
		},
	});

	const handleStopStream = () => {
		abortControllerRef.current?.abort();
		setIsStreaming(false);
		setToolActivity(null);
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

		const handleSseEvent = (
			rawEvent: string,
		): "continue" | "done" | "error" => {
			let eventType = "message";
			const dataLines: string[] = [];

			for (const line of rawEvent.split("\n")) {
				if (!line || line.startsWith(":")) continue;
				if (line.startsWith("event:")) {
					eventType = line.slice(6).trim();
				} else if (line.startsWith("data:")) {
					dataLines.push(line.slice(5).replace(/^ /, ""));
				}
			}

			const dataStr = dataLines.join("\n");

			if (eventType === "done") {
				return "done";
			}

			if (eventType === "error") {
				let errMessage = "Streaming error occurred.";
				if (dataStr) {
					try {
						const parsed = JSON.parse(dataStr);
						errMessage =
							parsed?.error || parsed?.message || parsed?.detail || dataStr;
					} catch {
						errMessage = dataStr;
					}
				}
				setStreamError(errMessage);
				toast.error(errMessage);
				return "error";
			}

			if (eventType === "tool") {
				if (dataStr) {
					try {
						const parsed = JSON.parse(dataStr);
						const toolLabel =
							parsed?.name ||
							parsed?.toolName ||
							parsed?.tool_call_id ||
							"tool";
						setToolActivity(`Tool executed: ${toolLabel}`);
					} catch {
						setToolActivity("Executing tool...");
					}
				} else {
					setToolActivity("Executing tool...");
				}
				return "continue";
			}

			if (dataStr) {
				try {
					const parsed = JSON.parse(dataStr);
					if (
						typeof parsed?.content === "string" &&
						parsed.content.length > 0
					) {
						setToolActivity(null);
						setStreamingResponse((prev) => prev + parsed.content);
					} else if (typeof parsed?.error === "string") {
						setStreamError(parsed.error);
						toast.error(parsed.error);
						return "error";
					}
				} catch {
					// Ignore malformed keepalive chunks
				}
			}

			return "continue";
		};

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

			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			let shouldStop = false;

			while (!shouldStop) {
				const { value, done } = await reader.read();
				if (done) {
					if (buffer.trim()) {
						handleSseEvent(buffer);
						buffer = "";
					}
					break;
				}

				buffer += decoder
					.decode(value, { stream: true })
					.replace(/\r\n/g, "\n");
				const events = buffer.split("\n\n");
				buffer = events.pop() ?? "";

				for (const rawEvent of events) {
					if (!rawEvent.trim()) continue;
					const status = handleSseEvent(rawEvent);
					if (status === "done" || status === "error") {
						shouldStop = true;
						break;
					}
				}
			}

			if (!controller.signal.aborted) {
				await props.queryClient.invalidateQueries({
					queryKey: ["loadedHistory", props.prjId, selectedHistory],
				});
				props.queryClient.invalidateQueries({
					queryKey: ["histories", props.prjId],
				});
			}
		} catch (err) {
			if (err instanceof DOMException && err.name === "AbortError") {
				await props.queryClient.invalidateQueries({
					queryKey: ["loadedHistory", props.prjId, selectedHistory],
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

	const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
		e.preventDefault();
		void sendMessage(inputMsg);
	};

	const messages = (loadedHistory?.[0]?.content ?? []).filter(
		(msg) => msg.role !== "system" && msg.role !== "tool",
	);

	// Auto-scroll chat to bottom as new messages or streaming tokens arrive
	const scrollKey = `${messages.length}:${streamingResponse.length}:${optimisticUserMsg ?? ""}:${toolActivity ?? ""}`;
	useEffect(() => {
		const el = chatScrollRef.current;
		if (el && scrollKey) {
			el.scrollTop = el.scrollHeight;
		}
	}, [scrollKey]);

	return (
		<div className="flex h-full flex-col overflow-hidden">
			<div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
				<Link
					to="/projects"
					className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
				>
					<ArrowLeft className="size-3.5" />
					Back to Projects
				</Link>

				{histories && (
					<HoverSelect
						items={histories.map((history) => ({
							name: history.name,
							value: history.id,
						}))}
						value={selectedHistory}
						action={(value) => {
							selectSession(String(value));
						}}
					/>
				)}

				<Button
					type="button"
					size="sm"
					onClick={() => createChatMutation.mutate()}
					disabled={createChatMutation.isPending}
				>
					{createChatMutation.isPending ? "Creating..." : "New Chat"}
				</Button>
			</div>

			{streamError && (
				<div
					role="alert"
					className="mx-3 mt-2 flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
				>
					<div className="flex items-center gap-2">
						<AlertCircle className="size-4 shrink-0" />
						<span>{streamError}</span>
					</div>
					<Button
						type="button"
						variant="ghost"
						size="xs"
						onClick={() => setStreamError(null)}
					>
						Dismiss
					</Button>
				</div>
			)}

			<ol ref={chatScrollRef} className="flex-1 overflow-auto">
				{isLoading && <li className="p-5 m-5 text-sm">Loading chat...</li>}

				{isHistoryError && (
					<li className="m-5 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
						{historyError instanceof Error
							? historyError.message
							: "Failed to load chat history."}
					</li>
				)}

				{!isLoading &&
					!isHistoryError &&
					messages.length === 0 &&
					!optimisticUserMsg &&
					!streamingResponse && (
						<li className="flex h-full items-center justify-center p-4 text-sm text-muted-foreground">
							<div>No chat session, select or start new</div>
						</li>
					)}

				{messages.map((msg, i) => (
					<MessageBubble
						// biome-ignore lint/suspicious/noArrayIndexKey: chat messages have no stable server id
						key={i}
						senderRole={msg.role}
						content={formatMessageContent(msg.content)}
					/>
				))}

				{optimisticUserMsg && (
					<MessageBubble senderRole="user" content={optimisticUserMsg} />
				)}

				{toolActivity && (
					<li className="mx-3 my-2 flex items-center gap-2 rounded-md border bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
						<Wrench className="size-3.5 animate-pulse" />
						<span>{toolActivity}</span>
					</li>
				)}

				{streamingResponse && (
					<MessageBubble senderRole="assistant" content={streamingResponse} />
				)}

				{isStreaming && !streamingResponse && !toolActivity && (
					<li className="mx-3 my-2 flex items-center gap-2 text-xs text-muted-foreground">
						<Loader2 className="size-3.5 animate-spin" />
						<span>Thinking...</span>
					</li>
				)}
			</ol>

			<form className="flex gap-2 border-t p-3" onSubmit={handleSubmit}>
				<Input
					name="msg"
					value={inputMsg}
					onChange={(e) => setInputMsg(e.target.value)}
					placeholder="Message here..."
					disabled={!isValidHistory}
				/>
				{isStreaming ? (
					<Button
						type="button"
						variant="destructive"
						onClick={handleStopStream}
					>
						<Square className="size-3.5" />
						Stop
					</Button>
				) : (
					<Button type="submit" disabled={!isValidHistory || !inputMsg.trim()}>
						Send
					</Button>
				)}
			</form>
		</div>
	);
}

function PreviewSkeleton({ label }: { label: string }) {
	return (
		<div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-muted/30 p-4 text-sm text-muted-foreground">
			<Loader2 className="size-5 animate-spin" />
			<span>Starting {label}...</span>
		</div>
	);
}

function PreviewError({
	label,
	error,
	onRetry,
}: {
	label: string;
	error: unknown;
	onRetry: () => void;
}) {
	return (
		<div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-destructive/5 p-4 text-center text-sm">
			<AlertCircle className="size-5 text-destructive" />
			<div className="space-y-1">
				<p className="font-medium text-destructive">Failed to load {label}</p>
				<p className="text-xs text-muted-foreground">
					{error instanceof Error ? error.message : "Container unavailable."}
				</p>
			</div>
			<Button type="button" variant="outline" size="sm" onClick={onRetry}>
				<RotateCw className="size-3.5" />
				Retry
			</Button>
		</div>
	);
}

function formatVmStateBadge(state?: string) {
	switch (state) {
		case "running":
			return {
				label: "VM Running",
				dot: "bg-emerald-500 animate-pulse",
				pill: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
			};
		case "restarting":
			return {
				label: "Restarting",
				dot: "bg-amber-500 animate-pulse",
				pill: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
			};
		case "paused":
			return {
				label: "VM Paused",
				dot: "bg-amber-400",
				pill: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
			};
		case "stopped":
			return {
				label: "VM Stopped",
				dot: "bg-slate-400",
				pill: "border-slate-400/40 bg-slate-500/10 text-slate-600 dark:text-slate-300",
			};
		case "missing":
			return {
				label: "VM Missing",
				dot: "bg-red-500",
				pill: "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300",
			};
		default:
			return {
				label: "Checking VM...",
				dot: "bg-slate-400 animate-pulse",
				pill: "border-border bg-muted text-muted-foreground",
			};
	}
}

function RouteComponent() {
	const getVmStatus = useServerFn(getVmStatusFn);
	const startVm = useServerFn(startVmFn);
	const stopVm = useServerFn(stopVmFn);
	const restartVm = useServerFn(restartVmFn);
	const recreateVm = useServerFn(recreateVmFn);

	const { prjId } = Route.useParams();
	const numericPrjId = Number(prjId);
	const queryClient = useQueryClient();
	const [isResizing, setIsResizing] = useState(false);
	const [vncReloadKey, setVncReloadKey] = useState(0);
	const [codeReloadKey, setCodeReloadKey] = useState(0);

	useEffect(() => {
		if (!isResizing) return;
		const stopResizing = () => setIsResizing(false);
		window.addEventListener("pointerup", stopResizing);
		window.addEventListener("pointercancel", stopResizing);
		return () => {
			window.removeEventListener("pointerup", stopResizing);
			window.removeEventListener("pointercancel", stopResizing);
		};
	}, [isResizing]);

	const {
		data: vmStatus,
		isLoading: isVmLoading,
		isError: isVmError,
		error: vmError,
		refetch: refetchVmStatus,
	} = useQuery({
		queryKey: ["vmStatus", prjId],
		queryFn: () => getVmStatus({ data: { projId: numericPrjId } }),
		refetchInterval: (query) =>
			query.state.data?.state === "restarting" ? 3_000 : 10_000,
	});

	const startVmMutation = useMutation({
		mutationFn: () => startVm({ data: { projId: numericPrjId } }),
		onSuccess: (next) => {
			queryClient.setQueryData(["vmStatus", prjId], next);
			queryClient.invalidateQueries({ queryKey: ["projects"] });
			setVncReloadKey((k) => k + 1);
			setCodeReloadKey((k) => k + 1);
			toast.success("Sandbox VM started and ready.");
		},
		onError: (err) => {
			toast.error(err instanceof Error ? err.message : "Failed to start VM");
		},
	});

	const stopVmMutation = useMutation({
		mutationFn: () => stopVm({ data: { projId: numericPrjId } }),
		onSuccess: (next) => {
			queryClient.setQueryData(["vmStatus", prjId], next);
			queryClient.invalidateQueries({ queryKey: ["projects"] });
			toast.success("Sandbox VM stopped.");
		},
		onError: (err) => {
			toast.error(err instanceof Error ? err.message : "Failed to stop VM");
		},
	});

	const restartVmMutation = useMutation({
		mutationFn: () => restartVm({ data: { projId: numericPrjId } }),
		onSuccess: (next) => {
			queryClient.setQueryData(["vmStatus", prjId], next);
			setVncReloadKey((k) => k + 1);
			setCodeReloadKey((k) => k + 1);
			toast.success("Sandbox VM restarted.");
		},
		onError: (err) => {
			toast.error(err instanceof Error ? err.message : "Failed to restart VM");
		},
	});

	const recreateVmMutation = useMutation({
		mutationFn: () => recreateVm({ data: { projId: numericPrjId } }),
		onSuccess: (next) => {
			queryClient.setQueryData(["vmStatus", prjId], next);
			queryClient.invalidateQueries({ queryKey: ["projects"] });
			setVncReloadKey((k) => k + 1);
			setCodeReloadKey((k) => k + 1);
			toast.success("Sandbox VM rebuilt and started.");
		},
		onError: (err) => {
			toast.error(err instanceof Error ? err.message : "Failed to rebuild VM");
		},
	});

	const isTransitioning =
		startVmMutation.isPending ||
		stopVmMutation.isPending ||
		restartVmMutation.isPending ||
		recreateVmMutation.isPending;

	const accessURL = vmStatus?.state === "running" ? vmStatus.accessUrl : null;
	const baseUrl = accessURL ? accessURL.replace(/\/+$/, "") : "";
	const vncUrl = baseUrl ? `${baseUrl}/vnc/index.html?autoconnect=true` : "";
	const codeServerUrl = baseUrl
		? `${baseUrl}/code-server/?folder=/home/gem`
		: "";

	const badge = formatVmStateBadge(vmStatus?.state);

	return (
		<ResizablePanelGroup
			orientation="horizontal"
			className="h-screen w-full rounded-lg border"
			onLayoutChanged={() => setIsResizing(false)}
		>
			{/* Left: chat/history panel */}
			<ResizablePanel defaultSize="40%">
				<Chat key={prjId} prjId={prjId} queryClient={queryClient} />
			</ResizablePanel>
			<ResizableHandle withHandle onPointerDown={() => setIsResizing(true)} />
			<ResizablePanel defaultSize="60%">
				<div className="flex h-full flex-col">
					{/* VM Lifecycle Control Bar */}
					<div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/50 px-3 py-2 text-xs">
						<div className="flex items-center gap-2">
							<Server className="size-3.5 text-muted-foreground" />
							<span
								data-testid="vm-status-badge"
								className={cn(
									"inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-medium",
									badge.pill,
								)}
							>
								<span className={cn("size-2 rounded-full", badge.dot)} />
								{isTransitioning
									? startVmMutation.isPending
										? "Starting VM..."
										: stopVmMutation.isPending
											? "Stopping VM..."
											: restartVmMutation.isPending
												? "Restarting VM..."
												: "Rebuilding VM..."
									: badge.label}
							</span>
							{vmStatus?.provider && (
								<span className="hidden rounded bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground border sm:inline">
									{vmStatus.provider === "kubernetes" ? "K8s" : "Docker"}
									{vmStatus.nodeName ? ` · ${vmStatus.nodeName}` : ""}
								</span>
							)}
							{vmStatus?.memoryLimitMb && (
								<span className="hidden text-muted-foreground sm:inline">
									{vmStatus.memoryLimitMb} MB RAM
								</span>
							)}
							{vmStatus?.storageSize && (
								<span
									className="hidden items-center gap-1 text-muted-foreground sm:inline-flex"
									title={
										vmStatus.storageBound
											? "Persistent /home/gem volume (Bound — preserved across Stop/Start/Restart)"
											: "Persistent /home/gem volume (Pending bind)"
									}
								>
									<HardDrive className="size-3" />
									{vmStatus.storageSize} Disk
								</span>
							)}
							{(vmStatus?.hostname || vmStatus?.containerId) && (
								<span
									className="hidden max-w-[240px] truncate font-mono text-[11px] text-muted-foreground md:inline"
									title={vmStatus.hostname ?? vmStatus.containerId ?? undefined}
								>
									{vmStatus.hostname ?? `#${vmStatus.containerId?.slice(-12)}`}
								</span>
							)}
						</div>

						<div className="flex items-center gap-1.5">
							{(vmStatus?.state === "stopped" ||
								vmStatus?.state === "paused") && (
								<Button
									type="button"
									size="xs"
									data-testid="vm-start-btn"
									disabled={isTransitioning}
									onClick={() => startVmMutation.mutate()}
									className="bg-emerald-600 text-white hover:bg-emerald-700"
								>
									{startVmMutation.isPending ? (
										<Loader2 className="size-3 animate-spin" />
									) : (
										<Play className="size-3" />
									)}
									Start VM
								</Button>
							)}

							{vmStatus?.state === "running" && (
								<>
									<Button
										type="button"
										size="xs"
										variant="outline"
										data-testid="vm-restart-btn"
										disabled={isTransitioning}
										onClick={() => restartVmMutation.mutate()}
									>
										{restartVmMutation.isPending ? (
											<Loader2 className="size-3 animate-spin" />
										) : (
											<RefreshCw className="size-3" />
										)}
										Restart
									</Button>
									<Button
										type="button"
										size="xs"
										variant="destructive"
										data-testid="vm-stop-btn"
										disabled={isTransitioning}
										onClick={() => stopVmMutation.mutate()}
									>
										{stopVmMutation.isPending ? (
											<Loader2 className="size-3 animate-spin" />
										) : (
											<Power className="size-3" />
										)}
										Stop
									</Button>
								</>
							)}

							{(vmStatus?.state === "missing" ||
								vmStatus?.state === "error") && (
								<Button
									type="button"
									size="xs"
									variant="outline"
									data-testid="vm-rebuild-btn"
									disabled={isTransitioning}
									onClick={() => recreateVmMutation.mutate()}
								>
									{recreateVmMutation.isPending ? (
										<Loader2 className="size-3 animate-spin" />
									) : (
										<RefreshCw className="size-3" />
									)}
									Rebuild VM
								</Button>
							)}
						</div>
					</div>

					{vmStatus && vmStatus.state !== "running" ? (
						<div className="flex flex-1 flex-col items-center justify-center gap-4 bg-muted/20 p-6 text-center">
							<div className="flex size-12 items-center justify-center rounded-full border bg-background shadow-sm">
								<Server className="size-6 text-muted-foreground" />
							</div>
							<div className="max-w-sm space-y-1">
								<h2 className="text-base font-semibold">
									{vmStatus.state === "restarting"
										? "Booting Sandbox VM on Cluster..."
										: vmStatus.state === "stopped" ||
												vmStatus.state === "paused"
											? "Sandbox VM is Stopped"
											: vmStatus.state === "missing"
												? "Sandbox VM Missing"
												: "Sandbox VM Unavailable"}
								</h2>
								<p className="text-xs text-muted-foreground">
									{vmStatus.error ??
										"Start the sandbox VM to access the live VNC browser, code-server IDE, and AI MCP tools."}
								</p>
							</div>
							<div className="flex items-center gap-2">
								{(vmStatus.state === "stopped" ||
									vmStatus.state === "paused") && (
									<Button
										type="button"
										size="sm"
										disabled={isTransitioning}
										onClick={() => startVmMutation.mutate()}
										className="bg-emerald-600 text-white hover:bg-emerald-700"
									>
										{startVmMutation.isPending ? (
											<Loader2 className="size-4 animate-spin" />
										) : (
											<Play className="size-4" />
										)}
										Start VM
									</Button>
								)}
								{(vmStatus.state === "missing" ||
									vmStatus.state === "error") && (
									<Button
										type="button"
										size="sm"
										disabled={isTransitioning}
										onClick={() => recreateVmMutation.mutate()}
									>
										{recreateVmMutation.isPending ? (
											<Loader2 className="size-4 animate-spin" />
										) : (
											<RefreshCw className="size-4" />
										)}
										Rebuild Sandbox VM
									</Button>
								)}
							</div>
						</div>
					) : (
						<ResizablePanelGroup
							orientation="vertical"
							className="flex-1"
							onLayoutChanged={() => setIsResizing(false)}
						>
							{/* top: VNC browser */}
							<ResizablePanel defaultSize="50%">
								<div className="flex h-full flex-col">
									<div className="flex items-center justify-between border-b bg-muted/40 px-3 py-1.5 text-xs">
										<span className="font-medium text-muted-foreground">
											Browser (VNC)
										</span>
										<div className="flex items-center gap-1">
											<Button
												type="button"
												variant="ghost"
												size="icon-xs"
												aria-label="Reload VNC"
												title="Reload VNC"
												disabled={!vncUrl}
												onClick={() => setVncReloadKey((k) => k + 1)}
											>
												<RotateCw className="size-3.5" />
											</Button>
											{vncUrl && (
												<Button
													asChild
													variant="ghost"
													size="icon-xs"
													aria-label="Open VNC in new tab"
													title="Open VNC in new tab"
												>
													<a
														href={vncUrl}
														target="_blank"
														rel="noopener noreferrer"
													>
														<ExternalLink className="size-3.5" />
													</a>
												</Button>
											)}
										</div>
									</div>
									<div className="relative flex-1 overflow-hidden">
										{isVmLoading && <PreviewSkeleton label="VNC browser" />}
										{isVmError && (
											<PreviewError
												label="VNC browser"
												error={vmError}
												onRetry={() => refetchVmStatus()}
											/>
										)}
										{vncUrl && (
											<iframe
												key={vncReloadKey}
												className={cn(
													"h-full w-full border-0",
													isResizing && "pointer-events-none",
												)}
												src={vncUrl}
												title="browser"
											/>
										)}
									</div>
								</div>
							</ResizablePanel>

							<ResizableHandle
								withHandle
								onPointerDown={() => setIsResizing(true)}
							/>

							{/* bottom: code-server */}
							<ResizablePanel defaultSize="50%">
								<div className="flex h-full flex-col">
									<div className="flex items-center justify-between border-b bg-muted/40 px-3 py-1.5 text-xs">
										<span className="font-medium text-muted-foreground">
											Code Server
										</span>
										<div className="flex items-center gap-1">
											<Button
												type="button"
												variant="ghost"
												size="icon-xs"
												aria-label="Reload Code Server"
												title="Reload Code Server"
												disabled={!codeServerUrl}
												onClick={() => setCodeReloadKey((k) => k + 1)}
											>
												<RotateCw className="size-3.5" />
											</Button>
											{codeServerUrl && (
												<Button
													asChild
													variant="ghost"
													size="icon-xs"
													aria-label="Open Code Server in new tab"
													title="Open Code Server in new tab"
												>
													<a
														href={codeServerUrl}
														target="_blank"
														rel="noopener noreferrer"
													>
														<ExternalLink className="size-3.5" />
													</a>
												</Button>
											)}
										</div>
									</div>
									<div className="relative flex-1 overflow-hidden">
										{isVmLoading && <PreviewSkeleton label="Code Server" />}
										{isVmError && (
											<PreviewError
												label="Code Server"
												error={vmError}
												onRetry={() => refetchVmStatus()}
											/>
										)}
										{codeServerUrl && (
											<iframe
												key={codeReloadKey}
												className={cn(
													"h-full w-full border-0",
													isResizing && "pointer-events-none",
												)}
												src={codeServerUrl}
												title="code-server"
											/>
										)}
									</div>
								</div>
							</ResizablePanel>
						</ResizablePanelGroup>
					)}
				</div>
			</ResizablePanel>
		</ResizablePanelGroup>
	);
}
