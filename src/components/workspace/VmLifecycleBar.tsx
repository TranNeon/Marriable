import {
	HardDrive,
	Loader2,
	Play,
	Power,
	RefreshCw,
	Server,
} from "lucide-react";
import { Button } from "#/components/ui/button";
import type { VmLifecycleInfo } from "#/lib/types/sandbox";
import { cn } from "#/lib/utils";
import { getVmStatusBadge } from "#/lib/vm-status-ui";

export interface VmLifecycleBarProps {
	vmStatus: VmLifecycleInfo | undefined;
	isTransitioning: boolean;
	transitionLabel: string | null;
	isStarting: boolean;
	isStopping: boolean;
	isRestarting: boolean;
	isRebuilding: boolean;
	onStart: () => void;
	onStop: () => void;
	onRestart: () => void;
	onRebuild: () => void;
}

export function VmLifecycleBar({
	vmStatus,
	isTransitioning,
	transitionLabel,
	isStarting,
	isStopping,
	isRestarting,
	isRebuilding,
	onStart,
	onStop,
	onRestart,
	onRebuild,
}: VmLifecycleBarProps) {
	const badge = getVmStatusBadge(vmStatus?.state);

	return (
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
					{transitionLabel ?? badge.label}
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
				{(vmStatus?.state === "stopped" || vmStatus?.state === "paused") && (
					<Button
						type="button"
						size="xs"
						data-testid="vm-start-btn"
						disabled={isTransitioning}
						onClick={onStart}
						className="bg-emerald-600 text-white hover:bg-emerald-700"
					>
						{isStarting ? (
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
							onClick={onRestart}
						>
							{isRestarting ? (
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
							onClick={onStop}
						>
							{isStopping ? (
								<Loader2 className="size-3 animate-spin" />
							) : (
								<Power className="size-3" />
							)}
							Stop
						</Button>
					</>
				)}

				{(vmStatus?.state === "missing" || vmStatus?.state === "error") && (
					<Button
						type="button"
						size="xs"
						variant="outline"
						data-testid="vm-rebuild-btn"
						disabled={isTransitioning}
						onClick={onRebuild}
					>
						{isRebuilding ? (
							<Loader2 className="size-3 animate-spin" />
						) : (
							<RefreshCw className="size-3" />
						)}
						Rebuild VM
					</Button>
				)}
			</div>
		</div>
	);
}
