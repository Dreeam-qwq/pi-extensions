import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { predict, samePrefix, withReply } from "../src/prediction.ts";
import { draft, loopback, reply } from "./loopback.ts";
import { block, type Group } from "./paired.ts";

const key = "x-codex-turn-metadata";
const immediate = async (_group: Group | "Z", run: () => Promise<void>) => run();

test("AB and BA: the loopback service sees just the registered B-only difference", async t => {
	const client = await loopback();
	t.after(client.close);
	const old = JSON.stringify({ existing: "preserve" });
	const base = {
		headers: { [key]: old, "x-other": "untouched" },
		onPayload: (payload: any) => ({ ...payload, client_metadata: { keep: "other", [key]: old } }),
	};
	const rows: Record<string, unknown>[] = [];
	for (const order of ["AB", "BA"] as const) {
		const offset = client.received.length;
		await block(client, order, { record: row => rows.push(row), window: immediate, beforeSend: client.beforeSend, base });
		const [main, one, two] = client.received.slice(offset);
		const [a, b] = order === "AB" ? [one, two] : [two, one];
		assert.equal(main.metadata, old);
		assert.equal(a.metadata, old);
		assert.equal(main.originator, "pi");
		assert.equal(a.originator, b.originator);
		assert.equal(a.userAgent, main.userAgent);
		assert.equal(a.userAgent, b.userAgent);
		assert.equal(b.metadata, b.body.client_metadata[key]);
		assert.deepEqual(JSON.parse(b.metadata!), {
			existing: "preserve", thread_source: "composer_predictions", turn_trigger: "composer_predictions", prediction_trigger: "live",
		});
		assert.deepEqual({ ...b.body, client_metadata: { ...b.body.client_metadata, [key]: old } }, a.body);
		assert.equal(a.body.max_output_tokens, 2000);
		assert.ok(samePrefix(main.body, a.body));
		assert.equal(a.body.input.filter((i: any) => i.role === "assistant").length, 1);
		assert.equal(a.body.input.length, main.body.input.length + 2);
		assert.ok(JSON.stringify(a.body.input.at(-2)).includes(reply));
		assert.ok(!JSON.stringify(a.body).includes(draft));
		assert.equal(base.headers[key], old);
	}
	assert.equal(client.received.length, 6);
	assert.equal(rows.filter(r => r.candidate).length, 4);
	assert.ok(!JSON.stringify(rows).includes("preserve"));
});

test("invalid, conflicting or dropped metadata and payload mutations stop the pair", async t => {
	const x = await loopback();
	t.after(x.close);
	for (const value of ["bad json", "[]", '{"thread_source":"conflict"}', '{"prediction_source_turn_id":"wrong"}', '{"a":1}']) {
		await assert.rejects(block(x, "AB", {
			base: { headers: { [key]: value } }, window: immediate, record() {}, beforeSend: x.beforeSend,
		}), /metadata/);
	}
	assert.equal(x.received.length, 0);
	for (const change of ["model", "tools", "input", "header", "body"]) {
		let count = 0;
		const registry: typeof x.registry = Object.create(x.registry);
		registry.streamSimple = (model, messages, opts) => {
			if (++count !== 3) return x.registry.streamSimple(model, messages, opts);
			return x.registry.streamSimple(model, messages, {
				...opts,
				async transformHeaders(headers) {
					const h = await opts!.transformHeaders!(headers);
					if (change === "header") delete h[key];
					return h;
				},
				async onPayload(payload, model) {
					const body: any = await opts!.onPayload!(payload, model);
					if (change === "body") delete body.client_metadata;
					if (change === "input") body.input.at(-1).content = [];
					if (change === "tools") body.tools = [{ name: "different" }];
					if (change === "model") body.model = "different";
					return body;
				},
			});
		};
		const before: number = x.received.length;
		await assert.rejects(block({ ...x, registry }, "AB", {
			record() {}, window: immediate, beforeSend: x.beforeSend,
		}), /changed|metadata/);
		assert.equal(x.received.length, before + 2);
	}
});

test("SSE parent with tools, prior tool results and image: only the user's follow-up reaches history", async t => {
	const x = await loopback();
	t.after(x.close);
	const history: Message[] = [
		{ role: "system", content: "Review only.", timestamp: 1, toolsAdded: [
			{ name: "inspect", description: "Never run", parameters: { type: "object", properties: {} } },
		] },
		{ role: "user", content: [{ type: "text", text: "review" }, { type: "image", mimeType: "image/png", data: "AA==" }], timestamp: 2 },
		{ ...fauxAssistantMessage({ type: "toolCall", name: "inspect", id: "call_1", arguments: {} }), model: x.model.id, provider: x.model.provider, api: x.model.api },
		{ role: "toolResult", toolCallId: "call_1", toolName: "inspect", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
	];
	const options = { sessionId: "session", transport: "sse" as const, reasoning: "low" as const };
	const answer = await x.registry.streamSimple(x.model, { messages: history }, options).result();
	assert.equal(answer.stopReason, "stop");
	const snapshot = withReply(history, answer);
	assert.equal(withReply(snapshot, answer).length, snapshot.length);
	const result = await predict({ ...x, history: snapshot, sessionId: options.sessionId, level: "low" }, "direct", new AbortController().signal);
	assert.equal(result.suggestion, draft);
	await x.registry.streamSimple(x.model, { messages: [...history, answer, { role: "user", content: "next", timestamp: 4 }] }, options).result();
	const [parent, prediction, follow] = x.received;
	assert.equal(x.received.length, 3);
	assert.ok(JSON.stringify(parent.body).includes('"name":"inspect"'));
	assert.ok(JSON.stringify(parent.body.input).includes("function_call_output"));
	assert.ok(JSON.stringify(parent.body.input).includes("input_image"));
	assert.ok(samePrefix(parent.body, prediction.body));
	assert.ok(samePrefix(parent.body, follow.body));
	assert.equal(follow.metadata, undefined);
	assert.ok(!JSON.stringify(follow.body).includes(draft));
	assert.ok(!JSON.stringify(follow.body).includes("Predict the user"));
});
