import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import {
	getVmStatusFn,
	recreateVmFn,
	restartVmFn,
	startVmFn,
	stopVmFn,
} from "#/lib/crud/project";
import type { VmLifecycleInfo } from "#/lib/types/sandbox";

interface VmActionOptions {
	prjId: string;
	mutationFn: () => Promise<VmLifecycleInfo>;
	successMessage: string;
	errorFallback: string;
	invalidateProjects?: boolean;
	onReloadPanes?: () => void;
}

function useVmAction({
	prjId,
	mutationFn,
	successMessage,
	errorFallback,
	invalidateProjects = false,
	onReloadPanes,
}: VmActionOptions) {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn,
		onSuccess: (next) => {
			queryClient.setQueryData(["vmStatus", prjId], next);
			if (invalidateProjects) {
				queryClient.invalidateQueries({ queryKey: ["projects"] });
			}
			onReloadPanes?.();
			toast.success(successMessage);
		},
		onError: (err) => {
			toast.error(err instanceof Error ? err.message : errorFallback);
		},
	});
}

export function useVmLifecycle(prjId: string) {
	const numericPrjId = Number(prjId);
	const getVmStatus = useServerFn(getVmStatusFn);
	const startVm = useServerFn(startVmFn);
	const stopVm = useServerFn(stopVmFn);
	const restartVm = useServerFn(restartVmFn);
	const recreateVm = useServerFn(recreateVmFn);

	const [vncReloadKey, setVncReloadKey] = useState(0);
	const [codeReloadKey, setCodeReloadKey] = useState(0);

	const reloadVnc = useCallback(() => {
		setVncReloadKey((k) => k + 1);
	}, []);

	const reloadCodeServer = useCallback(() => {
		setCodeReloadKey((k) => k + 1);
	}, []);

	const reloadAllPanes = useCallback(() => {
		reloadVnc();
		reloadCodeServer();
	}, [reloadVnc, reloadCodeServer]);

	const {
		data: vmStatus,
		isLoading: isVmLoading,
		isError: isVmError,
		error: vmError,
		refetch: refetchVmStatus,
	} = useQuery({
		queryKey: ["vmStatus", prjId],
		queryFn: () => getVmStatus({ data: { projId: numericPrjId } }),
		refetchInterval: (query) => {
			const state = query.state.data?.state;
			if (state === "restarting") return 3_000;
			if (state === "running") return 30_000;
			if (state === "stopped" || state === "missing" || state === "error") {
				return false;
			}
			return 5_000;
		},
		refetchIntervalInBackground: false,
	});

	const startVmMutation = useVmAction({
		prjId,
		mutationFn: () => startVm({ data: { projId: numericPrjId } }),
		successMessage: "Sandbox VM started and ready.",
		errorFallback: "Failed to start VM",
		invalidateProjects: true,
		onReloadPanes: reloadAllPanes,
	});

	const stopVmMutation = useVmAction({
		prjId,
		mutationFn: () => stopVm({ data: { projId: numericPrjId } }),
		successMessage: "Sandbox VM stopped.",
		errorFallback: "Failed to stop VM",
		invalidateProjects: true,
	});

	const restartVmMutation = useVmAction({
		prjId,
		mutationFn: () => restartVm({ data: { projId: numericPrjId } }),
		successMessage: "Sandbox VM restarted.",
		errorFallback: "Failed to restart VM",
		onReloadPanes: reloadAllPanes,
	});

	const recreateVmMutation = useVmAction({
		prjId,
		mutationFn: () => recreateVm({ data: { projId: numericPrjId } }),
		successMessage: "Sandbox VM rebuilt and started.",
		errorFallback: "Failed to rebuild VM",
		invalidateProjects: true,
		onReloadPanes: reloadAllPanes,
	});

	const transitionLabel = startVmMutation.isPending
		? "Starting VM..."
		: stopVmMutation.isPending
			? "Stopping VM..."
			: restartVmMutation.isPending
				? "Restarting VM..."
				: recreateVmMutation.isPending
					? "Rebuilding VM..."
					: null;

	const isTransitioning = transitionLabel !== null;

	return {
		vmStatus,
		isVmLoading,
		isVmError,
		vmError,
		refetchVmStatus,
		startVmMutation,
		stopVmMutation,
		restartVmMutation,
		recreateVmMutation,
		isTransitioning,
		transitionLabel,
		vncReloadKey,
		codeReloadKey,
		reloadVnc,
		reloadCodeServer,
	};
}
