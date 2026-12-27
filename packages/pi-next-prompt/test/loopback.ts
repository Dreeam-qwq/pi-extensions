import { once } from "node:events";
import { createServer } from "node:http";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { decode, Invalid } from "./paired.ts";

export const modelId = "gpt-6.3-astra";
export const draft = "请补充稳定排序的测试。";
export const reply = "Use merge sort. Should I add tests?";

export async function loopback() {
	const received: { body: any; metadata?: string; originator?: string; userAgent?: string }[] = [];
	const server = createServer(async (req, res) => {
		if (req.url !== "/codex/responses" || req.method !== "POST") {
			res.writeHead(404).end();
			return;
		}
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = decode(Buffer.concat(chunks), req.headers["content-encoding"] ?? null);
		const n = received.push({
			body, metadata: req.headers["x-codex-turn-metadata"] as string | undefined,
			originator: req.headers.originator as string, userAgent: req.headers["user-agent"],
		});
		const prediction = JSON.stringify(body.input.at(-1)).includes("Predict the user");
		const text = prediction ? JSON.stringify({ suggestion: draft }) : reply;
		const id = "resp_" + n;
		const item = { type: "message", id: "msg_" + n, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		for (const event of [
			{ type: "response.created", response: { id } },
			{ type: "response.output_item.added", item: { ...item, content: [] } },
			{ type: "response.output_item.done", item },
			{ type: "response.completed", response: { id, status: "completed", output: [item], model: body.model } },
		]) res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
		res.end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Invalid("loopback_unavailable");
	const baseUrl = "http://127.0.0.1:" + address.port;
	const beforeSend = (url: string) => {
		if (url !== baseUrl + "/codex/responses") throw new Invalid("not_loopback");
	};
	// Synthetic, non-refreshable fixture for the provider's required workspace claim.
	const claim = { "https://api.openai.com/auth": { chatgpt_account_id: "local" } };
	const access = "local." + Buffer.from(JSON.stringify(claim)).toString("base64") + ".test";
	const credential = { type: "oauth" as const, access, expires: Date.now() + 3600000, refresh: "", accountId: "local" };
	const runtime = await ModelRuntime.create({
		modelsPath: null, refreshOnCreate: false,
		credentials: {
			async read(id) { return id === "openai-codex" ? credential : undefined; },
			async list() { return [{ type: "oauth", providerId: "openai-codex" }]; },
			async modify() { throw new Error("fixture is read-only"); },
			async delete() { throw new Error("fixture is read-only"); },
		},
	});
	const model = { ...runtime.getModel("openai-codex", modelId)!, baseUrl };
	return {
		model, registry: runtime, received, beforeSend,
		close() { runtime.dispose(); server.close(); server.closeAllConnections(); },
	};
}
