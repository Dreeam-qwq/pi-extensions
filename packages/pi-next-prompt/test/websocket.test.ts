import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { predict, samePrefix } from "../src/prediction.ts";
import { draft, loopback } from "./loopback.ts";

test("a direct SSE prediction does not replace the main WebSocket continuation", async t => {
	const client = await loopback();
	t.after(client.close);
	const frames: any[] = [];
	class Socket extends EventTarget {
		readyState = 1;
		constructor() {
			super();
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}
		send(frame: string) {
			const body = JSON.parse(frame);
			frames.push(body);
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
	for (const enabled of [false, true]) {
		frames.length = 0;
		const sessionId = enabled ? "enabled" : "baseline";
		const history: Message[] = [user("review merge sort")];
		const main = async () => {
			const reply = await client.registry.streamSimple(client.model, { messages: [...history] }, {
				sessionId, reasoning: "low", transport: "auto", maxRetries: 0,
			}).result();
			assert.equal(reply.stopReason, "stop");
			history.push(reply);
		};
		await main();
		if (enabled) {
			const result = await predict({ ...client, history, sessionId, level: "low" }, "direct", new AbortController().signal);
			assert.equal(result.suggestion, draft);
			assert.equal(client.received.length, 1);
			assert.ok(samePrefix(frames[0], client.received[0].body));
		}
		history.push(user("follow up"));
		await main();
		assert.equal(frames.length, 2);
		assert.equal(frames[1].previous_response_id, "resp_1");
		assert.equal(frames[1].input.length, 1);
		assert.ok(!JSON.stringify(frames[1]).includes(draft));
	}
});
