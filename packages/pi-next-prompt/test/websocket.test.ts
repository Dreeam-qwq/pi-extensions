import assert from "node:assert/strict";
import { test } from "node:test";
import { getModels, normalizeContext, openAICodexResponsesApi, type Message } from "@earendil-works/pi-ai/compat";
import { predictionContext } from "../src/prediction.ts";

test("Pi Codex WS: measure the real JSON frames, not server cache hits", async t => {
	const model = { ...getModels("openai-codex")[0], baseUrl: "http://127.0.0.1:1" };
	const api = openAICodexResponsesApi();
	// The provider parses a workspace claim even on a fake socket. No credential or network.
	const fixture = { "https://api.openai.com/auth": { chatgpt_account_id: "local" } };
	const apiKey = "local." + Buffer.from(JSON.stringify(fixture)).toString("base64") + ".test";
	const frames: { previous?: string; bytes: number; key: string }[] = [];
	class Socket extends EventTarget {
		readyState = 1;
		constructor() {
			super();
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}
		send(frame: string) {
			const body = JSON.parse(frame);
			frames.push({ previous: body.previous_response_id, bytes: Buffer.byteLength(frame), key: body.prompt_cache_key });
			const id = "resp_" + frames.length;
			const item = { type: "message", id: "msg_" + frames.length, role: "assistant", status: "completed",
				content: [{ type: "output_text", text: "Want tests?", annotations: [] }] };
			setImmediate(() => {
				for (const event of [
					{ type: "response.created", response: { id } },
					{ type: "response.output_item.added", item: { ...item, content: [] } },
					{ type: "response.output_item.done", item },
					{ type: "response.completed", response: { id, status: "completed", output: [item] } },
				]) this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
			});
		}
		close() { this.readyState = 3; }
	}
	const original = globalThis.WebSocket;
	globalThis.WebSocket = Socket as any;
	t.after(() => { globalThis.WebSocket = original; });
	const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });
	for (const [i, variant] of ["off", "pi", "isolated"].entries()) {
		frames.length = 0;
		const sessionId = "main" + i;
		const history: Message[] = [user("test".repeat(1000))];
		const main = async () => {
			const reply = await api.streamSimple(model, normalizeContext({ messages: history }), {
				sessionId, apiKey, reasoning: "low", transport: "auto",
			}).result();
			assert.equal(reply.stopReason, "stop");
			history.push(reply);
		};
		await main();
		if (variant !== "off") {
			const result = await api.streamSimple(model, predictionContext(history), {
				sessionId: variant === "pi" ? sessionId : sessionId + "-draft", apiKey, reasoning: "low", maxTokens: 2000,
			}).result();
			assert.equal(result.stopReason, "stop");
			assert.equal(frames[0].key === frames[1].key, variant === "pi");
		}
		history.push(user("follow up"));
		await main();
		assert.equal(frames.length, variant === "off" ? 2 : 3);
		assert.equal(frames.at(-1)?.previous, "resp_1");
		t.diagnostic(JSON.stringify({ variant, model: model.id, bytes: frames.map(f => f.bytes), full: frames.filter(f => !f.previous).length }));
	}
});
