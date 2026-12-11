import { createFileRoute } from "@tanstack/react-router";
import { LoginForm } from "#/components/login-form";

export const Route = createFileRoute("/_layout/signin")({
	component: RouteComponent,
});

function RouteComponent() {
	return (
		<div className="flex justify-center">
			<LoginForm className="w-1/2"> </LoginForm>{" "}
		</div>
	);
}
