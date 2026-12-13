import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import * as schema from "#/db/auth-schema";
import { db } from "#/index"; // your drizzle instance

const defaultTrustedOrigins = [
	"http://localhost:3000",
	"http://127.0.0.1:3000",
	"http://[::1]:3000",
	"http://localhost:*",
	"http://127.0.0.1:*",
	"http://[::1]:*",
];

const extraTrustedOrigins = [
	process.env.BETTER_AUTH_URL,
	...(process.env.BETTER_AUTH_TRUSTED_ORIGINS?.split(",") ?? []),
]
	.map((origin) => origin?.trim())
	.filter((origin): origin is string => Boolean(origin));

export const auth = betterAuth({
	database: drizzleAdapter(db, {
		provider: "pg",
		schema,
	}),
	trustedOrigins: Array.from(
		new Set([...defaultTrustedOrigins, ...extraTrustedOrigins]),
	),
	emailAndPassword: {
		enabled: true,
	},
	plugins: [tanstackStartCookies()],
});
