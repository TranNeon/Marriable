import { spawnSync } from "node:child_process";
import fs from "node:fs";

export function loadDotEnv(filePath) {
	if (!fs.existsSync(filePath)) return;
	for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
		const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
		if (m && process.env[m[1]] === undefined) {
			process.env[m[1]] = m[2].trim();
		}
	}
}

export function runKubectl(opts, args, { stdin, allowFailure = false } = {}) {
	const fullArgs = opts.context ? ["--context", opts.context, ...args] : args;

	let res;
	if (opts.sshHost) {
		const quoted = fullArgs
			.map((a) => `'${String(a).replace(/'/g, "'\\''")}'`)
			.join(" ");
		res = spawnSync(
			"ssh",
			[
				"-o",
				"BatchMode=yes",
				"-o",
				"ConnectTimeout=15",
				opts.sshHost,
				`kubectl ${quoted}`,
			],
			{
				input: stdin,
				encoding: "utf8",
				windowsHide: true,
			},
		);
	} else {
		res = spawnSync("kubectl", fullArgs, {
			input: stdin,
			encoding: "utf8",
			windowsHide: true,
		});
	}

	if (res.status !== 0 && !allowFailure) {
		throw new Error(
			`kubectl ${args.join(" ")} failed (exit ${res.status}): ${(res.stderr || res.stdout || "").trim()}`,
		);
	}
	return {
		ok: res.status === 0,
		stdout: (res.stdout || "").trim(),
		stderr: (res.stderr || "").trim(),
	};
}
