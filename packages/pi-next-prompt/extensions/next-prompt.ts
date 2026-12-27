import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type EditorComponent, Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { predictCodex, type Source, type SourceQuery, type Turn } from "../src/codex.ts";
import { predictPi } from "../src/prediction.ts";

export default function (pi: ExtensionAPI) {
	const mode = process.env.PI_NEXT_PROMPT_MODE ?? "pi";
	let suggestion = "";
	let lastRequest: AgentMessage[] = [];
	let pending: AbortController | undefined;
	let redraw = () => {};
	let editor: (EditorComponent & { isShowingAutocomplete?(): boolean }) | undefined;
	let restore: (() => void) | undefined;
	let run = 0;
	let turnIndex: number | undefined;
	let binding = "none";
	let backend = "none";
	let status = "idle";
	let elapsed: number | undefined;

	pi.registerCommand("next-prompt", {
		description: "Show suggestion diagnostics (/next-prompt status)",
		handler: async (_args, ctx) => {
			const requested = ["off", "pi", "codex-native", "codex-sample"].includes(mode) ? mode : "invalid";
			ctx.ui.notify(`mode=${requested} backend=${backend} binding=${binding} result=${status} elapsed=${elapsed === undefined ? "-" : elapsed + "ms"}`, "info");
		},
	});

	function clear() {
		turnIndex = undefined;
		lastRequest = [];
		binding = "none";
		if (pending) {
			pending.abort();
			pending = undefined;
			status = "cancelled";
		}
		if (suggestion) {
			suggestion = "";
			redraw();
		}
	}

	pi.on("input", clear);
	pi.on("agent_start", () => { clear(); run++; });
	pi.on("turn_start", event => { turnIndex = event.turnIndex; });
	pi.on("session_before_switch", clear);
	pi.on("session_before_fork", clear);
	pi.on("session_before_tree", clear);
	pi.on("session_tree", clear);
	pi.on("session_before_compact", clear);
	pi.on("session_compact", clear);
	pi.on("model_select", clear);
	pi.on("thinking_level_select", clear);
	pi.on("session_shutdown", () => { clear(); restore?.(); });
	pi.on("context_with_system", event => {
		if (mode === "pi") lastRequest = event.messages;
	});

	function busy(ctx: ExtensionContext) {
		return ctx.hasPendingMessages() || (globalThis as any)[Symbol.for("pi-goal-loop.active")]?.()
			|| editor?.getText() || ctx.ui.getEditorText() || editor?.isShowingAutocomplete?.();
	}

	pi.on("agent_end", (event, ctx) => {
		if (turnIndex === undefined) return;
		const index = turnIndex;
		turnIndex = undefined; // consume this turn even when skipped
		const history = lastRequest;
		lastRequest = [];
		backend = "none";
		elapsed = undefined;
		status = "skipped";
		if (mode === "off") { status = "off"; return; }
		const reply = event.messages.at(-1);
		if (ctx.mode !== "tui" || !ctx.model || reply?.role !== "assistant" || reply.stopReason !== "stop" || busy(ctx)) return;
		const sessionId = ctx.sessionManager.getSessionId();
		const leafId = ctx.sessionManager.getLeafId();
		if (!leafId) { status = "no_source_thread"; return; }
		const turn: Turn = { sessionId, leafId, run, turnIndex: index, model: ctx.model.provider + "/" + ctx.model.id };

		let source: Source | undefined;
		if (mode === "codex-native" || mode === "codex-sample") {
			// Only the integration that ran this exact turn can supply a valid binding.
			pi.events.emit("pi-next-prompt:source", {
				...turn,
				provide(candidate) {
					if (candidate.sessionId === sessionId && candidate.leafId === leafId && candidate.run === turn.run
						&& candidate.turnIndex === index && candidate.model === turn.model && candidate.threadId && candidate.turnId) {
						source = candidate;
					}
				},
			} satisfies SourceQuery);
			if (!source) { status = "no_source_thread"; return; }
			binding = "bound";
			backend = mode === "codex-native" ? "thread/prediction/request" : "thread/sample";
		} else if (mode === "pi") {
			if (!history.length) { status = "no_context"; return; }
			backend = "streamSimple";
		} else { status = "invalid_mode"; return; }

		const controller = new AbortController();
		pending = controller;
		const start = Date.now();
		status = "pending";
		// Don't make the next main request wait for the suggestion.
		void (async () => {
			try {
				const result = mode === "pi"
					? await predictPi(ctx, [...history, reply], controller.signal)
					: await predictCodex(mode, source!, controller.signal);
				if (pending !== controller) return;
				if ("sent" in result && !result.sent) backend = "none";
				if (ctx.sessionManager.getSessionId() !== sessionId || ctx.sessionManager.getLeafId() !== leafId || turn.run !== run) {
					status = "stale_turn";
					return;
				}
				status = result.status;
				if (!result.text || busy(ctx)) return;
				suggestion = result.text;
				redraw();
			} catch {
				if (pending === controller) status = "request_failed";
			} finally {
				if (pending === controller) {
					elapsed = Date.now() - start;
					pending = undefined;
				}
			}
		})();
	});

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui" || mode === "off") return;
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
