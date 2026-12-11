import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import {
	createProjectFn,
	delProjectFn,
	getProjectsFn,
} from "#/lib/crud/project";

export const Route = createFileRoute("/projects/")({
	component: RouteComponent,
});

function RouteComponent() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const getProjects = useServerFn(getProjectsFn);
	const createProject = useServerFn(createProjectFn);
	const delProject = useServerFn(delProjectFn);

	const [projectName, setProjectName] = useState("My great idea");

	const {
		data: projects,
		isLoading,
		isError,
		error,
	} = useQuery({
		queryKey: ["projects"],
		queryFn: () => getProjects(),
	});

	const createMutation = useMutation({
		mutationFn: (name: string) => createProject({ data: { name } }),
		onSuccess: (created) => {
			queryClient.invalidateQueries({ queryKey: ["projects"] });
			setProjectName("");
			if (created?.id) {
				toast.success(`Sandbox VM "${created.name}" provisioned!`);
				navigate({
					to: "/projects/$prjId",
					params: { prjId: created.id.toString() },
				});
			}
		},
		onError: (err) => {
			toast.error(
				err instanceof Error ? err.message : "Failed to create project",
			);
		},
	});

	const deleteMutation = useMutation({
		mutationFn: (id: number) => delProject({ data: { id } }),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["projects"] });
		},
		onError: (err) => {
			toast.error(
				err instanceof Error ? err.message : "Failed to delete project",
			);
		},
	});

	const handleCreateSubmit = (e: React.FormEvent<HTMLFormElement>) => {
		e.preventDefault();
		const trimmed = projectName.trim() || "Untitled";
		createMutation.mutate(trimmed);
	};

	return (
		<div className="p-6 space-y-6">
			<form onSubmit={handleCreateSubmit} className="flex gap-2 max-w-md">
				<Input
					name="name"
					value={projectName}
					onChange={(e) => setProjectName(e.target.value)}
					placeholder="My great idea"
					disabled={createMutation.isPending}
				/>
				<Button type="submit" disabled={createMutation.isPending}>
					{createMutation.isPending ? "Creating..." : "Create project"}
				</Button>
			</form>

			{isLoading && (
				<div className="text-sm text-muted-foreground">Loading projects...</div>
			)}

			{isError && (
				<div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
					{error instanceof Error ? error.message : "Failed to load projects."}
				</div>
			)}

			{/* Grid Layout */}
			<div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
				{projects?.map((project) => {
					const isDeleting =
						deleteMutation.isPending && deleteMutation.variables === project.id;

					return (
						// biome-ignore lint/a11y/useSemanticElements: card container holds a nested Delete button
						<div
							role="button"
							tabIndex={0}
							onClick={() =>
								navigate({
									to: "/projects/$prjId",
									params: { prjId: project.id.toString() },
								})
							}
							onKeyDown={(e) => {
								if (e.key === "Enter" || e.key === " ") {
									e.preventDefault();
									navigate({
										to: "/projects/$prjId",
										params: { prjId: project.id.toString() },
									});
								}
							}}
							key={project.id}
							className="group flex flex-col border border-gray-200 rounded-md bg-white hover:border-blue-400 cursor-pointer transition-colors"
						>
							<div className="h-64 bg-gray-50 border-b border-gray-200 flex justify-center p-4 overflow-hidden rounded-t-md">
								<div className="w-full h-full bg-white shadow-sm border border-gray-100 p-2 text-gray-300 text-xs">
									[ TODO: Preview]
								</div>
							</div>

							{/* Document Metadata Footer */}
							<div className="p-3">
								<h3 className="text-sm font-medium text-gray-800 truncate mb-2">
									{project.name}
								</h3>

								<div className="flex items-center justify-between text-gray-500">
									<div className="flex items-center gap-2">
										<span
											className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
												project.vmState === "running"
													? "bg-emerald-100 text-emerald-700"
													: project.vmState === "stopped" ||
															project.vmState === "paused"
														? "bg-slate-100 text-slate-600"
														: "bg-red-100 text-red-700"
											}`}
										>
											<span
												className={`size-1.5 rounded-full ${
													project.vmState === "running"
														? "bg-emerald-500"
														: project.vmState === "stopped" ||
																project.vmState === "paused"
															? "bg-slate-400"
															: "bg-red-500"
												}`}
											/>
											{project.vmState === "running"
												? "Running"
												: project.vmState === "stopped"
													? "Stopped"
													: project.vmState === "paused"
														? "Paused"
														: "Missing"}
										</span>
									</div>

									<Button
										type="button"
										variant="destructive"
										size="sm"
										disabled={isDeleting}
										className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 transition-opacity"
										onClick={(e) => {
											e.stopPropagation();
											const label = project.name || "Untitled";
											if (
												window.confirm(
													`Delete project "${label}"? This will also remove its container.`,
												)
											) {
												deleteMutation.mutate(project.id);
											}
										}}
									>
										{isDeleting ? "Deleting..." : "Delete"}
									</Button>
								</div>
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}
