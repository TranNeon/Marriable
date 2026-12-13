import type { ChatCompletionMessageParam } from "openai/resources/index.mjs";
import { describe, expect, it, vi } from "vitest";

vi.mock("#/index", () => ({
	db: {},
	pool: { query: vi.fn() },
}));

import { PUBLISH_AI_TOOLS } from "#/lib/cloudflare-publish.server";
import { buildWorkspacePvcObject } from "#/lib/k8s/manifests";
import { checkK8sClusterHealth } from "#/lib/k8s/vm-lifecycle.server";
import { compactMessagesForLlm } from "#/routes/api/sse/chat";

describe("LLM context compaction", () => {
	it("preserves system prompt, recent 12 messages, and short/non-tool messages while compacting old long tool outputs", () => {
		const longHead = "HEAD_MARKER_".padEnd(180, "h");
		const longMid = "M".repeat(300);
		const longTail = "TAIL_MARKER_".padStart(120, "t");
		const longToolOutput = `${longHead}${longMid}${longTail}`;

		const messages: ChatCompletionMessageParam[] = [
			{ role: "system", content: "System instructions ".repeat(40) },
			{ role: "user", content: "Old user prompt ".repeat(40) },
			{ role: "assistant", content: "Old assistant message ".repeat(40) },
			{
				role: "tool",
				tool_call_id: "call_old_long",
				content: longToolOutput,
			},
			{
				role: "tool",
				tool_call_id: "call_old_short",
				content: "short tool output",
			},
		];

		// Append 12 recent messages (last of which is a long tool output that must NOT be compacted)
		for (let i = 0; i < 11; i++) {
			messages.push({ role: "user", content: `recent-${i}` });
		}
		messages.push({
			role: "tool",
			tool_call_id: "call_recent_long",
			content: longToolOutput,
		});

		const compacted = compactMessagesForLlm(messages);
		expect(compacted).toHaveLength(messages.length);

		// Index 0 system prompt untouched
		expect(compacted[0].content).toBe(messages[0].content);
		// Old user & assistant messages untouched
		expect(compacted[1].content).toBe(messages[1].content);
		expect(compacted[2].content).toBe(messages[2].content);

		// Old long tool output compacted with head + marker + tail
		const oldTool = compacted[3];
		expect(typeof oldTool.content).toBe("string");
		expect((oldTool.content as string).startsWith(longHead)).toBe(true);
		expect((oldTool.content as string).endsWith(longTail)).toBe(true);
		expect(oldTool.content as string).toContain(
			`...[compacted ${longToolOutput.length} chars]...`,
		);

		// Old short tool output untouched
		expect(compacted[4].content).toBe("short tool output");

		// Recent long tool output (within last 12) untouched
		expect(compacted[compacted.length - 1].content).toBe(longToolOutput);
	});
});

describe("Kubernetes health & storage spec contracts", () => {
	it("reports actionable error when KUBE_API_TOKEN is missing outside cluster", async () => {
		const prevToken = process.env.KUBE_API_TOKEN;
		const prevUrl = process.env.KUBE_API_URL;
		delete process.env.KUBE_API_TOKEN;
		process.env.KUBE_API_URL = "https://127.0.0.1:16443";

		try {
			const health = await checkK8sClusterHealth();
			expect(health.ok).toBe(false);
			expect(health.apiReachable).toBe(false);
			expect(health.gatewayReady).toBe(false);
			expect(health.message).toContain("pnpm k8s:bootstrap");
		} finally {
			if (prevToken === undefined) delete process.env.KUBE_API_TOKEN;
			else process.env.KUBE_API_TOKEN = prevToken;
			if (prevUrl === undefined) delete process.env.KUBE_API_URL;
			else process.env.KUBE_API_URL = prevUrl;
		}
	});

	it("omits storageClassName when no explicit storage class is given", () => {
		const pvc = buildWorkspacePvcObject(
			"marriable-sandboxes",
			"vm-default-sc",
			"5Gi",
		);
		expect("storageClassName" in pvc.spec).toBe(false);
		expect(pvc.spec.accessModes).toEqual(["ReadWriteOnce"]);
		expect(pvc.spec.resources.requests.storage).toBe("5Gi");
	});
});

describe("Cloudflare publish AI tools schema contract", () => {
	it("exposes valid OpenAI function schemas for publish_subdomain and unpublish_subdomain", () => {
		const byName = new Map(
			PUBLISH_AI_TOOLS.map((tool) => [
				tool.type === "function" ? tool.function.name : "",
				tool,
			]),
		);

		const pub = byName.get("publish_subdomain");
		expect(pub?.type).toBe("function");
		if (pub?.type === "function") {
			expect(pub.function.parameters?.required).toEqual(["subdomain", "port"]);
		}

		const unpub = byName.get("unpublish_subdomain");
		expect(unpub?.type).toBe("function");
		if (unpub?.type === "function") {
			expect(unpub.function.parameters?.required).toEqual(["subdomain"]);
		}
	});
});
