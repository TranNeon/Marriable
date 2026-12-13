import { Link } from "@tanstack/react-router";
import { AlertCircle, ArrowLeft, Loader2, Square, Wrench } from "lucide-react";
import { memo, useEffect, useRef } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import HoverSelect from "#/components/hover-select";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { useChatStream } from "#/hooks/use-chat-stream";
import { cn } from "#/lib/utils";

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

export interface ChatPanelProps {
	prjId: string;
}

export function ChatPanel({ prjId }: ChatPanelProps) {
	const {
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
		dismissStreamError,
		createChatMutation,
		sendMessage,
		stopStream,
	} = useChatStream(prjId);

	const chatScrollRef = useRef<HTMLOListElement | null>(null);

	// Auto-scroll chat to bottom as new messages or streaming tokens arrive
	const scrollKey = `${messages.length}:${streamingResponse.length}:${optimisticUserMsg ?? ""}:${toolActivity ?? ""}`;
	useEffect(() => {
		const el = chatScrollRef.current;
		if (el && scrollKey) {
			el.scrollTop = el.scrollHeight;
		}
	}, [scrollKey]);

	const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
		e.preventDefault();
		void sendMessage(inputMsg);
	};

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
						onClick={dismissStreamError}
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
					<Button type="button" variant="destructive" onClick={stopStream}>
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
