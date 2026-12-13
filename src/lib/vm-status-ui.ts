export interface VmStatusBadgeConfig {
	label: string;
	shortLabel: string;
	dot: string;
	pill: string;
	cardPill: string;
	cardDot: string;
}

export function getVmStatusBadge(state?: string): VmStatusBadgeConfig {
	switch (state) {
		case "running":
			return {
				label: "VM Running",
				shortLabel: "Running",
				dot: "bg-emerald-500 animate-pulse",
				pill: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
				cardPill: "bg-emerald-100 text-emerald-700",
				cardDot: "bg-emerald-500",
			};
		case "restarting":
			return {
				label: "Restarting",
				shortLabel: "Restarting",
				dot: "bg-amber-500 animate-pulse",
				pill: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
				cardPill: "bg-amber-100 text-amber-700",
				cardDot: "bg-amber-500 animate-pulse",
			};
		case "paused":
			return {
				label: "VM Paused",
				shortLabel: "Paused",
				dot: "bg-amber-400",
				pill: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
				cardPill: "bg-slate-100 text-slate-600",
				cardDot: "bg-slate-400",
			};
		case "stopped":
			return {
				label: "VM Stopped",
				shortLabel: "Stopped",
				dot: "bg-slate-400",
				pill: "border-slate-400/40 bg-slate-500/10 text-slate-600 dark:text-slate-300",
				cardPill: "bg-slate-100 text-slate-600",
				cardDot: "bg-slate-400",
			};
		case "missing":
			return {
				label: "VM Missing",
				shortLabel: "Missing",
				dot: "bg-red-500",
				pill: "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300",
				cardPill: "bg-red-100 text-red-700",
				cardDot: "bg-red-500",
			};
		case "error":
			return {
				label: "VM Error",
				shortLabel: "Error",
				dot: "bg-red-500",
				pill: "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300",
				cardPill: "bg-red-100 text-red-700",
				cardDot: "bg-red-500",
			};
		default:
			return {
				label: "Checking VM...",
				shortLabel: "Checking...",
				dot: "bg-slate-400 animate-pulse",
				pill: "border-border bg-muted text-muted-foreground",
				cardPill: "bg-slate-100 text-slate-600",
				cardDot: "bg-slate-400",
			};
	}
}
