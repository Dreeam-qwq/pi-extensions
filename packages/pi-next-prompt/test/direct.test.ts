import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { draft, loopback } from "./loopback.ts";
import { setTimeout as wait } from "node:timers/promises";
import type { FauxResponseStep, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { FakeUI, fauxAssistantMessage, fauxToolCall, plain, shortenTimers, startPi, until } from "../../../test/harness.mts";
import { parseSuggestion } from "../src/prediction.ts";

const next = fauxAssistantMessage('{"suggestion":"补上测试。","future":true}');
const main = fauxAssistantMessage("Should I add tests?");

async function setup(replies: FauxResponseStep[], mode = "direct") {
	const old = process.env.PI_NEXT_PROMPT_MODE;
	process.env.PI_NEXT_PROMPT_MODE = mode;
	try {
		const pi = await startPi({
			extensions: ["packages/pi-next-prompt/extensions/next-prompt.ts"], replies,
			settings: { retry: { enabled: false } },
			editor: () => {
				let text = "";
				return {
					setText: (s: string) => { text = s; },
					getText: () => text,
					handleInput: (s: string) => { text = s === "\x7f" ? text.slice(0, -1) : text + s; },
					render: (width: number) => ["", ("❯ " + text).padEnd(width), ""],
				};
			},
		});
		const editor = pi.ui.editor(pi.ui.tui, pi.ui.theme);
		return { ...pi, editor, line: () => plain(editor.render(40))[1] };
	} finally {
		if (old === undefined) delete process.env.PI_NEXT_PROMPT_MODE;
		else process.env.PI_NEXT_PROMPT_MODE = old;
	}
}

test("direct uses one separate SSE request, accepts an editable draft, and leaves no trace in history", async () => {
	let options: SimpleStreamOptions | undefined;
	let seen = "";
	const pi = await setup([main, (ctx, opts) => {
		options = opts;
		seen = JSON.stringify(ctx.messages);
		return next;
	}, main]);
	await pi.session.prompt("review");
	await until(() => pi.line().includes("补上测试。"));
	assert.equal(options?.transport, "sse");
	assert.equal(options?.maxTokens, 2000);
	assert.equal(options?.maxRetries, 0);
	assert.equal(options?.sessionId, pi.session.sessionManager.getSessionId());
	assert.equal(seen.split("Should I add tests?").length, 2);
	assert.ok(seen.includes("Predict the user"));
	await pi.runner.emit({ type: "agent_settled", aborted: false });
	pi.editor.handleInput("x");
	assert.equal(pi.line(), "❯ x");
	pi.editor.handleInput("\x7f");
	pi.editor.handleInput("\t");
	pi.editor.handleInput("!");
	assert.equal(pi.editor.getText(), "补上测试。!");
	assert.equal(pi.faux.getPendingResponseCount(), 1);
	assert.doesNotMatch(JSON.stringify(pi.session.messages), /Predict the user|补上测试/);
	await pi.dispose();
});

test("the installed Pi extension + real openai-codex provider reach only the loopback SSE service", async t => {
	const client = await loopback();
	t.after(client.close);
	const original = globalThis.fetch;
	globalThis.fetch = (url, init) => { client.beforeSend(String(url)); return original(url, init); };
	t.after(() => { globalThis.fetch = original; });
	const dir = process.env.PI_CODING_AGENT_DIR!;
	const loader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
		additionalExtensionPaths: [resolve(import.meta.dirname, "../extensions/next-prompt.ts")],
	});
	const old = process.env.PI_NEXT_PROMPT_MODE;
	process.env.PI_NEXT_PROMPT_MODE = "direct";
	try { await loader.reload(); }
	finally {
		if (old === undefined) delete process.env.PI_NEXT_PROMPT_MODE;
		else process.env.PI_NEXT_PROMPT_MODE = old;
	}
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, modelRuntime: client.registry, model: client.model, thinkingLevel: "low",
		resourceLoader: loader, noTools: "all", sessionManager: SessionManager.inMemory(dir),
		settingsManager: SettingsManager.inMemory({ transport: "sse", retry: { enabled: false } }),
	});
	try {
		const ui = new FakeUI();
		let text = "";
		ui.editor = () => ({ getText: () => text, setText: (s: string) => { text = s; }, handleInput() {}, render: () => ["", " ".repeat(50), ""] });
		await session.bindExtensions({ uiContext: ui.context(), mode: "tui" });
		const input = ui.editor(ui.tui, ui.theme);
		await session.prompt("review");
		await until(() => plain(input.render(50))[1] === draft);
		input.handleInput("\x1b[C");
		assert.equal(text, draft);
		assert.equal(client.received.length, 2);
		assert.equal(client.received[1].metadata, undefined);
		assert.equal(client.received[1].body.client_metadata, undefined);
		assert.equal(client.received[0].userAgent, client.received[1].userAgent);
		assert.doesNotMatch(JSON.stringify(session.messages), /Predict the user|请补充稳定排序/);
	} finally { session.dispose(); }
});

test("direct rejects malformed output, command prefixes, control characters and tool calls", () => {
	for (const value of [null, "", "NONE", "   ", "a\rb", "a\nb", "a\x00", "a\x1b", "a\u2028b", "x".repeat(101), " /login", "!!cmd", 1, []]) {
		assert.equal(parseSuggestion(fauxAssistantMessage(JSON.stringify({ suggestion: value })), "direct"), undefined);
	}
	for (const value of ["yes", "{}", "null", "[]", "```json\n{}\n```"]) assert.equal(parseSuggestion(fauxAssistantMessage(value), "direct"), undefined);
	assert.equal(parseSuggestion(fauxAssistantMessage(fauxToolCall("read", {})), "direct"), undefined);
});

test("off, unknown modes and unsuccessful replies generate nothing", async () => {
	for (const mode of ["off", "invalid", "direct"]) {
		const pi = await setup([mode === "direct" ? fauxAssistantMessage("", { stopReason: "aborted" }) : main, next], mode);
		await pi.session.prompt("review");
		assert.equal(pi.faux.getPendingResponseCount(), 1);
		await pi.dispose();
	}
});

test("a queued follow-up suppresses prediction on the first reply", async () => {
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	let started = false;
	const pi = await setup([async () => { started = true; await gate; return main; }, main, next, main]);
	const run = pi.session.prompt("review");
	await until(() => started);
	await pi.session.followUp("more");
	release();
	await run;
	await until(() => pi.line().includes("补上测试。"));
	assert.equal(pi.faux.getPendingResponseCount(), 1);
	assert.doesNotMatch(JSON.stringify(pi.session.messages), /Predict the user|补上测试/);
	await pi.dispose();
});

test("predicted tool calls never reach the tool runner and failures are not retried", async () => {
	for (const answer of [fauxAssistantMessage(fauxToolCall("read", { path: "unused" })), fauxAssistantMessage("invalid"),
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "failed" })]) {
		const pi = await setup([main, answer, next]);
		let tools = 0;
		pi.session.subscribe(e => { if (e.type === "tool_execution_start") tools++; });
		await pi.session.prompt("review");
		await until(() => pi.faux.getPendingResponseCount() === 1);
		await wait(10);
		assert.equal(pi.faux.getPendingResponseCount(), 1);
		assert.equal(tools, 0);
		assert.equal(pi.line().trim(), "❯");
		await pi.dispose();
	}
});

test("timeout, typing, submitting and lifecycle interrupts discard late answers", async t => {
	shortenTimers(t, 30_000, 150);
	for (const action of ["typing", "submit", "tree", "shutdown", "compact", "model", "timeout"]) {
		let signal: AbortSignal | undefined;
		let finish!: () => void;
		const gate = new Promise<void>(resolve => { finish = resolve; });
		const pi = await setup([main, async (_, opts) => { signal = opts?.signal; await gate; return next; }, main, fauxAssistantMessage('{"suggestion":null}')]);
		await pi.session.prompt("review");
		await until(() => signal);
		if (action === "typing") pi.editor.handleInput("x");
		if (action === "submit") await pi.session.prompt("another");
		if (action === "tree") await pi.runner.emit({ type: "session_tree", oldLeafId: "a", newLeafId: "b", fromExtension: false });
		if (action === "shutdown") await pi.dispose();
		if (action === "compact") await pi.runner.emit({ type: "session_before_compact" } as any);
		if (action === "model") await pi.runner.emit({ type: "model_select", model: pi.session.model!, previousModel: undefined, source: "set" });
		if (action === "timeout") await until(() => signal?.aborted);
		assert.ok(signal?.aborted);
		finish();
		await wait(5);
		assert.ok(!pi.line().includes("补上测试。"));
		assert.equal(pi.editor.getText(), action === "typing" ? "x" : "");
		if (action !== "shutdown") await pi.dispose();
	}
});
