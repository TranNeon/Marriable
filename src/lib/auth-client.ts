import { redirect } from "@tanstack/react-router";
import { createAuthClient } from "better-auth/react";

const serverBaseURL =
	typeof process !== "undefined" && process.env?.BETTER_AUTH_URL
		? process.env.BETTER_AUTH_URL
		: "http://localhost:3000";

export const authClient = createAuthClient({
	/** The base URL of the server (optional if you're using the same domain) */
	baseURL:
		typeof window !== "undefined" ? window.location.origin : serverBaseURL,
});

export const ensureAuthenticated = async (ctx: { location: Location }) => {
	const session = await authClient.getSession();
	if (!session.data?.session) {
		throw redirect({
			to: "/signin",
			search: {
				redirect: ctx.location.href,
			},
		});
	}
};
