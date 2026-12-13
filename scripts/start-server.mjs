import "dotenv/config";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import serverEntry from "../dist/server/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const clientDistDir = path.resolve(rootDir, "dist/client");

const MIME_TYPES = {
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
};

function resolveStaticFile(reqPathname) {
	if (!reqPathname || reqPathname === "/") return null;
	let decoded;
	try {
		decoded = decodeURIComponent(reqPathname);
	} catch {
		return null;
	}
	const relative = decoded.replace(/^\/+/, "");
	if (!relative) return null;
	const candidate = path.resolve(clientDistDir, relative);
	if (!candidate.startsWith(clientDistDir + path.sep)) {
		return null;
	}
	try {
		const stat = fs.statSync(candidate);
		if (stat.isFile()) return { filePath: candidate, size: stat.size };
	} catch {
		return null;
	}
	return null;
}

function serveStaticFile(req, res, pathname) {
	const match = resolveStaticFile(pathname);
	if (!match) return false;

	const ext = path.extname(match.filePath).toLowerCase();
	const contentType = MIME_TYPES[ext] || "application/octet-stream";
	const isHashedAsset = pathname.startsWith("/assets/");

	res.writeHead(200, {
		"Content-Type": contentType,
		"Content-Length": String(match.size),
		"Cache-Control": isHashedAsset
			? "public, max-age=31536000, immutable"
			: "public, max-age=300",
	});

	if (req.method === "HEAD") {
		res.end();
		return true;
	}

	const stream = fs.createReadStream(match.filePath);
	stream.on("error", () => {
		if (!res.headersSent) {
			res.writeHead(500);
		}
		res.end();
	});
	stream.pipe(res);
	return true;
}

function buildWebRequest(req, abortSignal) {
	const protoHeader = req.headers["x-forwarded-proto"];
	const proto =
		typeof protoHeader === "string" ? protoHeader.split(",")[0].trim() : "http";
	const host = req.headers.host || `127.0.0.1:${process.env.PORT || 3000}`;
	const url = `${proto}://${host}${req.url || "/"}`;

	const headers = new Headers();
	for (const [key, value] of Object.entries(req.headers)) {
		if (value === undefined) continue;
		if (Array.isArray(value)) {
			for (const item of value) headers.append(key, item);
		} else {
			headers.set(key, value);
		}
	}

	const hasBody = req.method !== "GET" && req.method !== "HEAD";
	const init = {
		method: req.method,
		headers,
		signal: abortSignal,
	};

	if (hasBody) {
		init.body = Readable.toWeb(req);
		init.duplex = "half";
	}

	return new Request(url, init);
}

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "0.0.0.0";

const server = http.createServer(async (req, res) => {
	const rawUrl = req.url || "/";
	const pathname = rawUrl.split("?")[0];

	if (
		(req.method === "GET" || req.method === "HEAD") &&
		serveStaticFile(req, res, pathname)
	) {
		return;
	}

	const abortController = new AbortController();
	res.on("close", () => {
		if (!res.writableEnded) {
			abortController.abort();
		}
	});

	try {
		const webRequest = buildWebRequest(req, abortController.signal);
		const webResponse = await serverEntry.fetch(webRequest);

		const outHeaders = {};
		for (const [key, value] of webResponse.headers.entries()) {
			if (key.toLowerCase() === "set-cookie") continue;
			outHeaders[key] = value;
		}
		const setCookies =
			typeof webResponse.headers.getSetCookie === "function"
				? webResponse.headers.getSetCookie()
				: [];
		if (setCookies.length > 0) {
			outHeaders["set-cookie"] = setCookies;
		}

		res.writeHead(webResponse.status, outHeaders);

		if (!webResponse.body || req.method === "HEAD") {
			res.end();
			return;
		}

		const reader = webResponse.body.getReader();
		try {
			while (true) {
				const { value, done } = await reader.read();
				if (done) break;
				if (abortController.signal.aborted || res.destroyed) break;
				if (!res.write(Buffer.from(value))) {
					await new Promise((resolve) => res.once("drain", resolve));
				}
			}
		} finally {
			reader.releaseLock();
			if (!res.writableEnded) res.end();
		}
	} catch (err) {
		if (abortController.signal.aborted) {
			if (!res.writableEnded) res.end();
			return;
		}
		console.error("[server] Unhandled error:", err);
		if (!res.headersSent) {
			res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
		}
		if (!res.writableEnded) {
			res.end("Internal Server Error");
		}
	}
});

server.listen(port, host, () => {
	console.log(
		`[marriable] Production server listening on http://${host}:${port}`,
	);
});

function shutdown(signal) {
	console.log(`[marriable] Received ${signal}, shutting down...`);
	server.close(() => {
		process.exit(0);
	});
	setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
