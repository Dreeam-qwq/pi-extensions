import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { predictCodex } from "../src/codex.ts";
import { PROMPT } from "../src/prediction.ts";
import { appServer, followUp, task } from "./app-server.ts";

const bin = process.env.NEXT_PROMPT_CODEX_BIN;

test("isolated Codex CLI: probe dispatch, sample a persistent root, then continue only the parent", { skip: !bin }, async t => {
	const requests: any[] = [];
	const draft = "Add the regression tests.";
	const server = createServer(async (req, res) => {
		if (req.url !== "/v1/responses" || req.method !== "POST") {
			res.writeHead(404).end();
			return;
		}
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		const n = requests.push(body);
		const text = JSON.stringify(body.input).includes(PROMPT) ? draft : "Use merge sort. Want tests?";
		const item = { type: "message", id: "msg_" + n, role: "assistant", content: [{ type: "output_text", text }] };
		const id = "resp_" + n;
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		for (const event of [
			{ type: "response.created", response: { id } },
			{ type: "response.output_item.done", item },
			{ type: "response.completed", response: { id, status: "completed", output: [item] } },
		]) res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
		res.end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => { server.close(); server.closeAllConnections(); });
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const app = await appServer(bin!, address.port);
	t.after(app.close);
	const missing = "00000000-0000-0000-0000-000000000000";
	await assert.rejects(app.rpc("thread/sample", { threadId: missing, expectedTurnId: missing, prompt: PROMPT }),
		{ code: -32600, message: /loaded source/ });
	assert.equal(requests.length, 0);

	for (const mode of ["off", "codex-native", "codex-sample"] as const) {
		const offset: number = requests.length;
		const threadId = await app.start();
		const turnId = await app.turn(threadId, task);
		const read = async () => (await app.rpc("thread/read", { threadId, includeTurns: true })).thread.turns;
		const before = await read();
		assert.equal(before.length, 1);
		assert.equal(before[0].id, turnId);
		assert.equal(before[0].status, "completed");
		assert.equal(requests.length, offset + 1);

		if (mode !== "off") {
			const source = { threadId, turnId, connection: app.connection, isCurrent: () => before.at(-1).id === turnId };
			const prediction = await predictCodex(mode, source, new AbortController().signal);
			t.diagnostic(JSON.stringify({ mode, result: prediction.status, extraRequests: requests.length - offset - 1 }));
			assert.deepEqual(await read(), before);
			if (mode === "codex-native") {
				// The pinned CLI declares this method but rejects it at dispatch.
				assert.deepEqual(prediction, { status: "unsupported", sent: true });
				assert.equal(requests.length, offset + 1);
				continue;
			}
			assert.equal(prediction.text, draft);
			assert.equal(requests.length, offset + 2);
			const [parent, sample] = requests.slice(offset);
			assert.ok(parent.tools.length > 0);
			for (const field of ["tools", "model", "reasoning", "tool_choice", "parallel_tool_calls"]) {
				assert.deepEqual(sample[field], parent[field], field);
			}
			// Codex regenerates only the leading developer message id on the temporary fork.
			assert.equal(parent.input[0].role, "developer");
			assert.deepEqual({ ...sample.input[0], id: parent.input[0].id }, parent.input[0]);
			assert.deepEqual(sample.input.slice(1, parent.input.length), parent.input.slice(1));
			assert.ok(JSON.stringify(sample.input.at(-2)).includes("Want tests?"));
			assert.ok(JSON.stringify(sample.input.at(-1)).includes(PROMPT));
		}

		await app.turn(threadId, followUp);
		assert.equal(requests.length, offset + (mode === "off" ? 2 : 3));
		const input = JSON.stringify(requests.at(-1).input);
		assert.ok(input.includes(task) && input.includes(followUp) && input.includes("Want tests?"));
		assert.ok(!input.includes(PROMPT) && !input.includes(draft));
		const after = await read();
		assert.equal(after.length, 2);
		assert.deepEqual(after[0], before[0]);
		assert.ok(!JSON.stringify(after).includes(draft));
	}
});
