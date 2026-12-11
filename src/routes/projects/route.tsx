import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { getSession } from "#/lib/auth-session";

export const Route = createFileRoute("/projects")({
	component: RouteComponent,
	beforeLoad: async ({ location }) => {
		const session = await getSession();
		if (!session?.session) {
			throw redirect({
				to: "/signin",
				search: {
					// (Do not use `router.state.resolvedLocation` as it can
					// potentially lag behind the actual current location)
					redirect: location.href,
				},
			});
		}
	},
});

function RouteComponent() {
	return <Outlet> </Outlet>;
}
