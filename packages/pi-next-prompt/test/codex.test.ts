import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { predictCodex, type Connection, type SourceQuery } from "../src/codex.ts";
import { PROMPT } from "../src/prediction.ts";
import { fauxAssistantMessage, plain, startPi, until } from "../../../test/harness.mts";

const native = "codex-native";
const sample = "codex-sample";
const signal = new AbortController().signal;

function fake() {
	const closed = new AbortController();
	const listeners = new Set<Parameters<Connection["subscribe"]>[0]>();
	const calls: { method: string; params: object }[] = [];
	const connection: Connection = {
		disconnected: closed.signal,
		request(method, params) {
			const id = "rpc-" + calls.push({ method, params });
			return { id, result: Promise.resolve({}) };
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	const source = { connection, threadId: "thread", turnId: "turn", isCurrent: () => true };
	function update(text?: string, extra = {}) {
		for (const listener of listeners) listener("thread/prediction/updated", {
			threadId: source.threadId, sourceTurnId: source.turnId, result: { type: "completed", text }, ...extra,
		});
	}
	return { closed, connection, source, calls, listeners, update };
}

test("an early notification must match both ids and still needs a successful ACK", async () => {
	const f = fake();
	const send = f.connection.request;
	f.connection.request = (method, params) => {
		f.update("wrong", { threadId: "other" });
		f.update("wrong", { sourceTurnId: "other" });
		f.update("first");
		f.update("duplicate");
		return send(method, params);
	};
	assert.equal((await predictCodex(native, f.source, signal)).text, "first");
	assert.deepEqual(f.calls, [{ method: "thread/prediction/request", params: { threadId: "thread", sourceTurnId: "turn" } }]);
	assert.equal(f.listeners.size, 0);
	f.connection.request = () => {
		f.update("must not appear");
		return { id: 2, result: Promise.reject({ code: 401 }) };
	};
	assert.deepEqual(await predictCodex(native, f.source, signal), { sent: true, status: "auth_failed" });
});

test("ACK alone, timeout, disconnect, failure, stale turns and empty results never produce drafts", async () => {
	for (const reason of ["timeout", "cancelled", "disconnected", "failed", "stale_turn", "empty", "protocol_error"]) {
		const f = fake();
		const abort = new AbortController();
		const p = predictCodex(native, f.source, abort.signal, 40);
		await wait(1);
		assert.equal(f.listeners.size, 1);
		switch (reason) {
			case "timeout": await wait(45); break;
			case "cancelled": abort.abort(); break;
			case "disconnected": f.closed.abort(); break;
			case "stale_turn": f.source.isCurrent = () => false; f.update("old"); break;
			case "empty": f.update(); break;
			default: f.update("", { result: { type: reason } });
		}
		f.update("late");
		assert.deepEqual(await p, { sent: true, status: reason });
		assert.equal(f.listeners.size, 0);
		assert.equal(f.calls.length, 1);
	}
});

test("unsupported is scoped to one method and connection; no fallback", async () => {
	const f = fake();
	f.connection.request = (method, params) => ({
		id: f.calls.push({ method, params }), result: Promise.reject({ code: -32601 }),
	});
	assert.deepEqual(await predictCodex(native, f.source, signal), { status: "unsupported", sent: true });
	assert.deepEqual(await predictCodex(native, f.source, signal), { status: "unsupported", sent: false });
	assert.equal(f.calls.length, 1);
	assert.equal(f.listeners.size, 0);
	const next = fake();
	const p = predictCodex(native, next.source, signal);
	next.update("new");
	assert.equal((await p).text, "new");
});

test("sample uses only final text from the latest turn and never executes tools", async () => {
	const f = fake();
	const send = f.connection.request;
	for (const [extra, status] of [
		[{ text: null }, "empty"], [{ text: "ok", toolCalls: [{}] }, "filtered"],
		[{ sourceTurnId: "old" }, "stale_turn"], [{ text: 7 }, "protocol_error"], [{ text: "ok" }, "completed"],
	] as const) {
		f.connection.request = (method, params) => ({
			...send(method, params), result: Promise.resolve({ sourceTurnId: "turn", responseId: "id", ...extra }),
		});
		const answer = await predictCodex(sample, f.source, signal);
		assert.equal(answer.status, status);
		assert.equal(answer.text, status === "completed" ? "ok" : undefined);
	}
	assert.equal(f.calls.length, 5);
	assert.deepEqual(f.calls[0], { method: "thread/sample", params: { threadId: "thread", expectedTurnId: "turn", prompt: PROMPT, allowInProgressTurn: false } });
	f.source.isCurrent = () => false;
	assert.deepEqual(await predictCodex(sample, f.source, signal), { sent: false, status: "stale_turn" });
});

test("cancel a pending sample by its actual JSON-RPC id", async () => {
	const f = fake();
	const send = f.connection.request;
	f.connection.request = (method, params) => ({ ...send(method, params), result: new Promise(() => {}) });
	const abort = new AbortController();
	const p = predictCodex(sample, f.source, abort.signal);
	abort.abort();
	assert.equal((await p).status, "cancelled");
	assert.equal(f.calls.length, 2);
	assert.deepEqual(f.calls[1], { method: "thread/sample/cancel", params: { requestId: "rpc-1" } });
});

const extension = "packages/pi-next-prompt/extensions/next-prompt.ts";
const bridge = "packages/pi-next-prompt/test/bridge.ts";
const key = Symbol.for("test.next-prompt.source");

async function harness(mode: string, bind?: (query: SourceQuery) => void) {
	const original = process.env.PI_NEXT_PROMPT_MODE;
	process.env.PI_NEXT_PROMPT_MODE = mode;
	(globalThis as any)[key] = bind;
	try {
		const pi = await startPi({
			extensions: bind ? [bridge, extension] : [extension],
			replies: ["first", "second", "unused"].map(text => fauxAssistantMessage(text)),
			editor: () => {
				let text = "";
				return {
					getText: () => text,
					setText: (value: string) => { text = value; },
					handleInput: (data: string) => { text += data; },
					render: (width: number) => ["", ("❯ " + text).padEnd(width), ""],
				};
			},
		});
		const input = pi.ui.editor(pi.ui.tui, pi.ui.theme);
		const line = () => plain(input.render(36))[1];
		return { ...pi, input, line, dispose: async () => { delete (globalThis as any)[key]; await pi.dispose(); } };
	} finally {
		if (original === undefined) delete process.env.PI_NEXT_PROMPT_MODE;
		else process.env.PI_NEXT_PROMPT_MODE = original;
	}
}

test("ordinary Pi sessions, invalid modes, and mismatched bindings never spend a prediction", async () => {
	const f = fake();
	for (const mode of [native, sample, "off", "typo", "stale"]) {
		const pi = mode === "stale" ? await harness(native, q => q.provide({ ...q, ...f.source, leafId: "wrong" })) : await harness(mode);
		await pi.session.prompt("main");
		await pi.command("/next-prompt status");
		const reason = mode === "off" ? "off" : mode === "typo" ? "invalid_mode" : "no_source_thread";
		assert.ok(pi.ui.notes.at(-1)?.message.includes("backend=none binding=none result=" + reason));
		assert.equal(pi.faux.getPendingResponseCount(), 2);
		await pi.dispose();
	}
	assert.equal(f.calls.length, 0);
});

test("a simulated host gives an editable draft exactly once without appending history", async () => {
	const f = fake();
	const pi = await harness(native, query => query.provide({ ...query, ...f.source }));
	await pi.session.prompt("main");
	await pi.runner.emit({ type: "agent_end", messages: pi.session.messages });
	assert.equal(f.calls.length, 1);
	f.update("test draft");
	await until(() => pi.line().includes("test draft"));
	pi.input.handleInput("\x1b[C");
	assert.equal(pi.input.getText(), "test draft");
	assert.ok(!JSON.stringify(pi.session.messages).includes("test draft"));
	assert.equal(pi.faux.getPendingResponseCount(), 2);
	assert.equal(pi.ui.notes.length, 0);
	await pi.dispose();
});

test("typing, submitting, changing branches and shutting down detach the previous waiter", async () => {
	for (const action of ["type", "submit", "branch", "shutdown"]) {
		const f = fake();
		const pi = await harness(native, q => q.provide({ ...q, ...f.source, turnId: q.run === 1 ? "turn" : "new" }));
		await pi.session.prompt("first");
		assert.equal(f.listeners.size, 1);
		if (action === "type") pi.input.handleInput("x");
		if (action === "branch") await pi.runner.emit({ type: "session_tree", oldLeafId: "a", newLeafId: "b", fromExtension: false });
		if (action === "submit") await pi.session.prompt("second");
		if (action === "shutdown") await pi.dispose();
		f.update("late");
		await wait(1);
		assert.ok(!pi.line().includes("late"));
		assert.equal(pi.input.getText(), action === "type" ? "x" : "");
		assert.equal(f.listeners.size, action === "submit" ? 1 : 0);
		if (action !== "shutdown") await pi.dispose();
		assert.equal(f.listeners.size, 0);
	}
});
