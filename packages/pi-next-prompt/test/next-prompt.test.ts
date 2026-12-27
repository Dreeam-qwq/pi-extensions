import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fauxAssistantMessage, plain, startPi, until } from "../../../test/harness.mts";

/** Pi's input box, reduced to what next-prompt relies on: its text, and a first content line with the cursor (_) and then spaces. */
const editor = () => {
	let text = "";
	return {
		menu: false,
		isShowingAutocomplete() { return this.menu; },
		getText: () => text,
		setText: (value: string) => void (text = value),
		handleInput: (data: string) => void (data === "\x7f" ? (text = text.slice(0, -1)) : /^[ -~]$/.test(data) ? (text += data) : undefined),
		render: (width: number) => ["─".repeat(width), `> ${text}_`.padEnd(width), "─".repeat(width)],
		invalidate() {},
	};
};

async function suggest(suggestion: string) {
	const pi = await startPi({ extensions: ["packages/pi-next-prompt/extensions/next-prompt.ts"], editor, replies: [fauxAssistantMessage("Shall I add tests?"), fauxAssistantMessage(suggestion)] });
	const input = pi.ui.editor(pi.ui.tui, pi.ui.theme, undefined);
	await pi.session.prompt("refactor it");
	await until(() => pi.faux.getPendingResponseCount() === 0);
	await new Promise((r) => setTimeout(r, 20));
	return { pi, input, line: () => plain(input.render(40))[1] };
}

test("the suggested next prompt shows in the empty input, hides while typing and tab takes it", async () => {
	const { pi, input, line } = await suggest('"yes, add tests"');
	assert.equal(line(), "> _yes, add tests");

	input.handleInput("n");
	assert.equal(line(), "> n_");
	input.handleInput("\x7f");
	assert.equal(line(), "> _yes, add tests");

	input.handleInput("\t");
	assert.equal(input.getText(), "yes, add tests");
	await pi.dispose();
});

test("the underlying editor owns keys while completing; Chinese fits a narrow terminal", async () => {
	const { pi, input, line } = await suggest("继续补充测试");
	for (let width = 3; width <= 18; width++) assert.ok(visibleWidth(input.render(width)[1]) <= width);
	assert.equal(plain(input.render(10))[1], "> _继续…");
	input.menu = true;
	assert.equal(line(), "> _");
	for (const key of ["\t", "\x1b[C", "\x1b"]) input.handleInput(key);
	assert.equal(input.getText(), "");
	input.menu = false;
	assert.equal(line(), "> _继续补充测试");
	input.handleInput("\x1b[C");
	assert.equal(input.getText(), "继续补充测试");
	await pi.dispose();
});

test("existing drafts and non-interactive requests don't trigger another call", async () => {
	for (const mode of ["tui", "print"] as const) {
		const pi = await startPi({ extensions: ["packages/pi-next-prompt/extensions/next-prompt.ts"], editor, mode,
			replies: [fauxAssistantMessage("Done"), fauxAssistantMessage("unused")] });
		if (mode === "tui") pi.ui.editor(pi.ui.tui, pi.ui.theme).setText("draft");
		await pi.session.prompt("main");
		assert.equal(pi.faux.getPendingResponseCount(), 1);
		await pi.dispose();
	}
});

test("shutdown restores the previous editor and repeated starts don't stack wrappers", async () => {
	const pi = await startPi({ extensions: ["packages/pi-next-prompt/extensions/next-prompt.ts"], editor });
	await pi.runner.emit({ type: "session_start", reason: "reload" });
	assert.notEqual(pi.ui.editor, editor);
	await pi.dispose();
	assert.equal(pi.ui.editor, editor);
});

test("esc dismisses the suggestion", async () => {
	const { pi, input, line } = await suggest("yes");
	input.handleInput("\x1b");
	assert.equal(line(), "> _");
	input.handleInput("\t");
	assert.equal(input.getText(), "");
	await pi.dispose();
});

test("a reply that isn't a short one-line prompt isn't suggested", async () => {
	for (const reply of ["", "NONE", "first line\nsecond line", "x".repeat(101), "a\rb", "a\x1b[2J", "a\t", "a\u009b", "a\u202eb", "a\u2028b"]) {
		const { pi, line } = await suggest(reply);
		assert.equal(line(), "> _");
		await pi.dispose();
	}
});

test("no prompt is suggested while pi-goal-loop has a goal", async (t) => {
	(globalThis as any)[Symbol.for("pi-goal-loop.active")] = () => true;
	t.after(() => delete (globalThis as any)[Symbol.for("pi-goal-loop.active")]);
	const pi = await startPi({ extensions: ["packages/pi-next-prompt/extensions/next-prompt.ts"], editor, replies: [fauxAssistantMessage("Shall I add tests?"), fauxAssistantMessage("yes")] });
	await pi.session.prompt("refactor it");
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(pi.faux.getPendingResponseCount(), 1);
	await pi.dispose();
});
