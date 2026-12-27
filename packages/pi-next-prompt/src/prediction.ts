import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { normalizeContext, type AssistantMessage, type ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const CLASSIC = `[Suggestion mode] Predict what the user will type next in this conversation. Write it the way they would: a short instruction, question or reply in their language and tone, under 12 words. A good suggestion is the obvious next step, such as approving something you proposed or asking for the follow-up they are likely to want. Reply with only the suggestion, no quotes. If there is no obvious next step, reply with exactly: NONE`;
const DIRECT = `Predict the user's most natural next message from this conversation, in their language and tone. Do not invent facts, grant permission, or use tools. Return only JSON: {"suggestion":"one short sentence"} or {"suggestion":null} if the next step is unclear.`;

export interface Snapshot {
	history: AgentMessage[];
	model: NonNullable<ExtensionContext["model"]>;
	level: ExtensionContext["thinkingLevel"];
	sessionId: string;
	registry: Pick<ExtensionContext["modelRegistry"], "streamSimple">;
}

export function withReply(messages: AgentMessage[], reply: AssistantMessage) {
	const last = messages.at(-1);
	const included = last === reply || (last?.role === "assistant" && reply.responseId && last.responseId === reply.responseId);
	return included ? [...messages] : [...messages, reply];
}

export function parseSuggestion(answer: AssistantMessage, mode: "classic" | "direct") {
	if (answer.stopReason !== "stop" || answer.content.some(p => p.type === "toolCall")) return;
	const raw = answer.content.map(p => p.type === "text" ? p.text : "").join("");
	let text = raw;
	if (mode === "direct") {
		try {
			const value = JSON.parse(raw)?.suggestion;
			if (typeof value !== "string") return;
			text = value;
		} catch { return; }
	}
	if (/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(text)) return;
	text = text.trim();
	if (mode === "classic") text = text.replace(/^["'`]|["'`]$/g, "").trim();
	if (!text || text.length > 100 || /^none\.?$/i.test(text) || (mode === "direct" && /^[!/]/.test(text))) return;
	return text;
}

// An earlier extension may have transformed the actual Responses body after context_with_system.
export function samePrefix(parent: any, next: any) {
	return Array.isArray(parent?.input) && Array.isArray(next?.input)
		&& next.input.length > parent.input.length
		&& isDeepStrictEqual(parent.input, next.input.slice(0, parent.input.length))
		&& ["model", "instructions", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "prompt_cache_key", "service_tier"]
			.every(key => isDeepStrictEqual(parent[key], next[key]));
}

type Hooks = Pick<ModelsSimpleStreamOptions, "headers" | "onPayload" | "fetch" | "transformHeaders" | "onProviderStreamEvent">;

export async function predict(snapshot: Snapshot, mode: "classic" | "direct", signal: AbortSignal, hooks: Hooks = {}) {
	const { history, model, registry, level, sessionId } = snapshot;
	const prompt = mode === "classic" ? CLASSIC : DIRECT;
	const ask: AgentMessage = { role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() };
	const context = normalizeContext({ messages: convertToLlm([...history, ask]) });
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(new DOMException("Prediction timeout", "TimeoutError")), 30_000);
	const stop = AbortSignal.any([controller.signal, signal]);
	try {
		stop.throwIfAborted();
		const response = registry.streamSimple(model, context, {
			...hooks,
			...(mode === "direct" ? { transport: "sse", maxRetries: 0 } : {}),
			reasoning: model.reasoning && level !== "off" ? level : undefined,
			maxTokens: 2000,
			sessionId,
			signal: stop,
		}).result();
		// Some providers finish late even after aborting their transport.
		let onAbort!: () => void;
		const aborted = new Promise<never>((_, reject) => {
			onAbort = () => reject(stop.reason);
			stop.addEventListener("abort", onAbort, { once: true });
			if (stop.aborted) onAbort();
		});
		const answer = await Promise.race([response, aborted]).finally(() => stop.removeEventListener("abort", onAbort));
		stop.throwIfAborted();
		return { answer, suggestion: parseSuggestion(answer, mode) };
	} finally {
		clearTimeout(timeout);
	}
}
