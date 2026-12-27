import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type EditorComponent, Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { predict, samePrefix, withReply, type Snapshot } from "../src/prediction.ts";

export default function (pi: ExtensionAPI) {
	const mode = process.env.PI_NEXT_PROMPT_MODE ?? "classic";
	if (mode !== "classic" && mode !== "direct") return;

	let suggestion = "";
	let lastRequest: AgentMessage[] = [];
	let parent: unknown;
	let ready: (Snapshot & { leaf: string | null }) | undefined;
	let pending: AbortController | undefined;
	let redraw = () => {};
	let editor: (EditorComponent & { isShowingAutocomplete?(): boolean }) | undefined;
	let restore: (() => void) | undefined;

	function clear() {
		lastRequest = [];
		parent = undefined;
		ready = undefined;
		pending?.abort();
		pending = undefined;
		if (suggestion) {
			suggestion = "";
			redraw();
		}
	}
	function busy(ctx: ExtensionContext) {
		return ctx.hasPendingMessages() || (globalThis as any)[Symbol.for("pi-goal-loop.active")]?.()
			|| editor?.getText() || ctx.ui.getEditorText() || editor?.isShowingAutocomplete?.();
	}
	pi.on("input", clear);
	pi.on("agent_start", clear);
	pi.on("session_before_switch", clear);
	pi.on("session_before_fork", clear);
	pi.on("session_before_tree", clear);
	pi.on("session_tree", clear);
	pi.on("session_before_compact", clear);
	pi.on("session_compact", clear);
	pi.on("model_select", clear);
	pi.on("thinking_level_select", clear);
	pi.on("session_shutdown", () => { clear(); restore?.(); });
	pi.on("context_with_system", (event, ctx) => {
		if (ctx.mode === "tui") lastRequest = [...event.messages];
		parent = undefined;
	});
	if (mode === "direct") pi.on("before_provider_request", (event, ctx) => {
		if (ctx.model?.api === "openai-codex-responses" && lastRequest.length) parent = event.payload;
	});

	pi.on("agent_end", (event, ctx) => {
		const reply = event.messages.at(-1);
		const messages = lastRequest;
		lastRequest = [];
		if (!messages.length || !ctx.model || reply?.role !== "assistant" || reply.stopReason !== "stop"
			|| reply.content.some(p => p.type === "toolCall") || busy(ctx)) return;
		ready = {
			history: withReply(messages, reply), model: ctx.model, level: ctx.thinkingLevel,
			sessionId: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId(), registry: ctx.modelRegistry,
		};
	});

	// agent_end can be followed by a queued continuation. Consume the last snapshot once, only at idle.
	pi.on("agent_settled", (event, ctx) => {
		const snapshot = ready;
		const prefix = parent;
		ready = undefined;
		parent = undefined;
		if (!snapshot || event.aborted || !ctx.isIdle() || busy(ctx)) return;
		const current = () => ctx.sessionManager.getSessionId() === snapshot.sessionId && ctx.sessionManager.getLeafId() === snapshot.leaf
			&& ctx.model?.provider === snapshot.model.provider && ctx.model.id === snapshot.model.id;
		if (!current()) return;
		const controller = new AbortController();
		pending = controller;
		void predict(snapshot, mode, controller.signal, {
			onPayload(payload) {
				if (prefix && !samePrefix(prefix, payload)) throw new Error("Prediction prefix changed");
			},
		}).then(result => {
			if (!result.suggestion || pending !== controller || !current() || busy(ctx)) return;
			suggestion = result.suggestion;
			redraw();
		}).catch(() => { /* suggestions are optional */ }).finally(() => {
			if (pending === controller) pending = undefined;
		});
	});

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		restore?.();
		const previous = ctx.ui.getEditorComponent();
		const wrap: NonNullable<typeof previous> = (tui, theme, keybindings) => {
			const input = previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings);
			editor = input;
			redraw = () => tui.requestRender();
			const free = () => input === editor && input.getText() === "" && !editor.isShowingAutocomplete?.();
			const handleInput = input.handleInput.bind(input);
			input.handleInput = data => {
				if (free()) {
					if (suggestion && (matchesKey(data, Key.tab) || matchesKey(data, Key.right))) {
						input.setText(suggestion);
						clear();
						return;
					}
					if (suggestion && matchesKey(data, Key.escape)) { clear(); return; }
				}
				handleInput(data);
				if (pending && (input.getText() || matchesKey(data, Key.escape))) clear();
			};
			const render = input.render.bind(input);
			input.render = width => {
				const lines = [...render(width)];
				const blank = suggestion && free() ? lines[1]?.match(/ {3,}$/)?.[0] : undefined;
				if (blank) {
					const ghost = truncateToWidth(suggestion, blank.length - 2, "…");
					lines[1] = lines[1].slice(0, -blank.length) + ctx.ui.theme.fg("muted", ghost) + " ".repeat(blank.length - visibleWidth(ghost));
				}
				return lines;
			};
			return input;
		};
		ctx.ui.setEditorComponent(wrap);
		restore = () => {
			editor = undefined;
			if (ctx.ui.getEditorComponent() === wrap) ctx.ui.setEditorComponent(previous);
		};
	});
}
