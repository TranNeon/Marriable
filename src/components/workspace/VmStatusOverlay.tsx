import { Loader2, Play, RefreshCw, Server } from "lucide-react";
import { Button } from "#/components/ui/button";
import type { VmLifecycleInfo } from "#/lib/types/sandbox";

export interface VmStatusOverlayProps {
	vmStatus: VmLifecycleInfo;
	isTransitioning: boolean;
	isStarting: boolean;
	isRebuilding: boolean;
	onStart: () => void;
	onRebuild: () => void;
}

function getOverlayHeading(state: VmLifecycleInfo["state"]): string {
	switch (state) {
		case "restarting":
			return "Booting Sandbox VM on Cluster...";
		case "stopped":
		case "paused":
			return "Sandbox VM is Stopped";
		case "missing":
			return "Sandbox VM Missing";
		default:
			return "Sandbox VM Unavailable";
	}
}

export function VmStatusOverlay({
	vmStatus,
	isTransitioning,
	isStarting,
	isRebuilding,
	onStart,
	onRebuild,
}: VmStatusOverlayProps) {
	return (
		<div className="flex flex-1 flex-col items-center justify-center gap-4 bg-muted/20 p-6 text-center">
			<div className="flex size-12 items-center justify-center rounded-full border bg-background shadow-sm">
				<Server className="size-6 text-muted-foreground" />
			</div>
			<div className="max-w-sm space-y-1">
				<h2 className="text-base font-semibold">
					{getOverlayHeading(vmStatus.state)}
				</h2>
				<p className="text-xs text-muted-foreground">
					{vmStatus.error ??
						"Start the sandbox VM to access the live VNC browser, code-server IDE, and AI MCP tools."}
				</p>
			</div>
			<div className="flex items-center gap-2">
				{(vmStatus.state === "stopped" || vmStatus.state === "paused") && (
					<Button
						type="button"
						size="sm"
						disabled={isTransitioning}
						onClick={onStart}
						className="bg-emerald-600 text-white hover:bg-emerald-700"
					>
						{isStarting ? (
							<Loader2 className="size-4 animate-spin" />
						) : (
							<Play className="size-4" />
						)}
						Start VM
					</Button>
				)}
				{(vmStatus.state === "missing" || vmStatus.state === "error") && (
					<Button
						type="button"
						size="sm"
						disabled={isTransitioning}
						onClick={onRebuild}
					>
						{isRebuilding ? (
							<Loader2 className="size-4 animate-spin" />
						) : (
							<RefreshCw className="size-4" />
						)}
						Rebuild Sandbox VM
					</Button>
				)}
			</div>
		</div>
	);
}
