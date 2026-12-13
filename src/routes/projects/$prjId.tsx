import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
	ResizableHandle,
	ResizablePanel,
	ResizablePanelGroup,
} from "#/components/ui/resizable";
import { ChatPanel } from "#/components/workspace/ChatPanel";
import { SandboxIframePane } from "#/components/workspace/SandboxIframePane";
import { VmLifecycleBar } from "#/components/workspace/VmLifecycleBar";
import { VmStatusOverlay } from "#/components/workspace/VmStatusOverlay";
import { useVmLifecycle } from "#/hooks/use-vm-lifecycle";

export const Route = createFileRoute("/projects/$prjId")({
	component: RouteComponent,
});

function RouteComponent() {
	const { prjId } = Route.useParams();
	const [isResizing, setIsResizing] = useState(false);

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
	} = useVmLifecycle(prjId);

	const accessURL = vmStatus?.state === "running" ? vmStatus.accessUrl : null;
	const baseUrl = accessURL ? accessURL.replace(/\/+$/, "") : "";
	const buildPaneUrl = (panePath: string) => {
		if (!baseUrl) return "";
		if (vmStatus?.authRequired && vmStatus.accessToken) {
			return `${baseUrl}/_marriable_auth?token=${encodeURIComponent(vmStatus.accessToken)}&next=${encodeURIComponent(panePath)}`;
		}
		return `${baseUrl}${panePath}`;
	};
	const vncUrl = buildPaneUrl("/vnc/index.html?autoconnect=true");
	const codeServerUrl = buildPaneUrl("/code-server/?folder=/home/gem");

	return (
		<ResizablePanelGroup
			orientation="horizontal"
			className="h-screen w-full rounded-lg border"
			onLayoutChanged={() => setIsResizing(false)}
		>
			{/* Left: chat/history panel */}
			<ResizablePanel defaultSize="40%">
				<ChatPanel key={prjId} prjId={prjId} />
			</ResizablePanel>
			<ResizableHandle withHandle onPointerDown={() => setIsResizing(true)} />
			<ResizablePanel defaultSize="60%">
				<div className="flex h-full flex-col">
					<VmLifecycleBar
						vmStatus={vmStatus}
						isTransitioning={isTransitioning}
						transitionLabel={transitionLabel}
						isStarting={startVmMutation.isPending}
						isStopping={stopVmMutation.isPending}
						isRestarting={restartVmMutation.isPending}
						isRebuilding={recreateVmMutation.isPending}
						onStart={() => startVmMutation.mutate()}
						onStop={() => stopVmMutation.mutate()}
						onRestart={() => restartVmMutation.mutate()}
						onRebuild={() => recreateVmMutation.mutate()}
					/>

					{vmStatus && vmStatus.state !== "running" ? (
						<VmStatusOverlay
							vmStatus={vmStatus}
							isTransitioning={isTransitioning}
							isStarting={startVmMutation.isPending}
							isRebuilding={recreateVmMutation.isPending}
							onStart={() => startVmMutation.mutate()}
							onRebuild={() => recreateVmMutation.mutate()}
						/>
					) : (
						<ResizablePanelGroup
							orientation="vertical"
							className="flex-1"
							onLayoutChanged={() => setIsResizing(false)}
						>
							{/* top: VNC browser */}
							<ResizablePanel defaultSize="50%">
								<SandboxIframePane
									label="Browser (VNC)"
									actionLabel="VNC"
									statusLabel="VNC browser"
									iframeTitle="browser"
									url={vncUrl}
									reloadKey={vncReloadKey}
									onReload={reloadVnc}
									isLoading={isVmLoading}
									isError={isVmError}
									error={vmError}
									onRetry={() => refetchVmStatus()}
									isResizing={isResizing}
								/>
							</ResizablePanel>

							<ResizableHandle
								withHandle
								onPointerDown={() => setIsResizing(true)}
							/>

							{/* bottom: code-server */}
							<ResizablePanel defaultSize="50%">
								<SandboxIframePane
									label="Code Server"
									iframeTitle="code-server"
									url={codeServerUrl}
									reloadKey={codeReloadKey}
									onReload={reloadCodeServer}
									isLoading={isVmLoading}
									isError={isVmError}
									error={vmError}
									onRetry={() => refetchVmStatus()}
									isResizing={isResizing}
								/>
							</ResizablePanel>
						</ResizablePanelGroup>
					)}
				</div>
			</ResizablePanel>
		</ResizablePanelGroup>
	);
}
