import { AlertCircle, ExternalLink, Loader2, RotateCw } from "lucide-react";
import { Button } from "#/components/ui/button";
import { cn } from "#/lib/utils";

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

export interface SandboxIframePaneProps {
	label: string;
	actionLabel?: string;
	statusLabel?: string;
	iframeTitle: string;
	url: string;
	reloadKey: number;
	onReload: () => void;
	isLoading: boolean;
	isError: boolean;
	error: unknown;
	onRetry: () => void;
	isResizing: boolean;
}

export function SandboxIframePane({
	label,
	actionLabel = label,
	statusLabel = label,
	iframeTitle,
	url,
	reloadKey,
	onReload,
	isLoading,
	isError,
	error,
	onRetry,
	isResizing,
}: SandboxIframePaneProps) {
	return (
		<div className="flex h-full flex-col">
			<div className="flex items-center justify-between border-b bg-muted/40 px-3 py-1.5 text-xs">
				<span className="font-medium text-muted-foreground">{label}</span>
				<div className="flex items-center gap-1">
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						aria-label={`Reload ${actionLabel}`}
						title={`Reload ${actionLabel}`}
						disabled={!url}
						onClick={onReload}
					>
						<RotateCw className="size-3.5" />
					</Button>
					{url && (
						<Button
							asChild
							variant="ghost"
							size="icon-xs"
							aria-label={`Open ${actionLabel} in new tab`}
							title={`Open ${actionLabel} in new tab`}
						>
							<a href={url} target="_blank" rel="noopener noreferrer">
								<ExternalLink className="size-3.5" />
							</a>
						</Button>
					)}
				</div>
			</div>
			<div className="relative flex-1 overflow-hidden">
				{isLoading && <PreviewSkeleton label={statusLabel} />}
				{isError && (
					<PreviewError label={statusLabel} error={error} onRetry={onRetry} />
				)}
				{url && (
					<iframe
						key={reloadKey}
						className={cn(
							"h-full w-full border-0",
							isResizing && "pointer-events-none",
						)}
						src={url}
						title={iframeTitle}
					/>
				)}
			</div>
		</div>
	);
}
