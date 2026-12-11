import "dotenv/config";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as authSchema from "./db/auth-schema";
import * as appRelations from "./db/relation";
import * as appSchema from "./db/schema";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
	throw new Error("DATABASE_URL environment variable is not set");
}

const globalForDb = globalThis as typeof globalThis & {
	__pgPool?: Pool;
};

export const pool =
	globalForDb.__pgPool ??
	new Pool({
		connectionString,
		max: 10,
		idleTimeoutMillis: 30_000,
		connectionTimeoutMillis: 10_000,
		ssl:
			process.env.DATABASE_SSL === "true"
				? { rejectUnauthorized: false }
				: undefined,
	});

globalForDb.__pgPool = pool;

const schema = {
	...authSchema,
	...appSchema,
	...appRelations,
};

export const db = drizzle(pool, { schema });
