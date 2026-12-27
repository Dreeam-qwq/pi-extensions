import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { normalizeContext } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export const PROMPT = `[Suggestion mode] Predict what the user will type next in this conversation. Write it the way they would: a short instruction, question or reply in their language and tone, under 12 words. A good suggestion is the obvious next step, such as approving something you proposed or asking for the follow-up they are likely to want. Reply with only the suggestion, no quotes. If there is no obvious next step, reply with exactly: NONE`;

export interface Prediction {
	status: string;
	text?: string;
}

export function suggestion(raw: unknown): Prediction {
	if (raw == null) return { status: "empty" };
	if (typeof raw !== "string") return { status: "protocol_error" };
	if (/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(raw)) return { status: "filtered" };
	const text = raw.trim().replace(/^["'`]|["'`]$/g, "").trim();
	if (!text || /^none\.?$/i.test(text)) return { status: "empty" };
	return text.length > 100 ? { status: "filtered" } : { status: "completed", text };
}

export function predictionContext(history: AgentMessage[]) {
	const ask: AgentMessage = { role: "user", content: [{ type: "text", text: PROMPT }], timestamp: Date.now() };
	return normalizeContext({ messages: convertToLlm([...history, ask]) });
}

export async function predictPi(ctx: ExtensionContext, history: AgentMessage[], signal: AbortSignal): Promise<Prediction> {
	const model = ctx.model!;
	const level = ctx.thinkingLevel;
	const answer = await ctx.modelRegistry.streamSimple(model, predictionContext(history), {
		reasoning: model.reasoning && level !== "off" ? level : undefined,
		maxTokens: 2000,
		sessionId: ctx.sessionManager.getSessionId(),
		signal,
	}).result();
	if (answer.stopReason !== "stop" || answer.content.some(part => part.type === "toolCall")) return { status: answer.stopReason === "aborted" ? "cancelled" : "model_error" };
	return suggestion(answer.content.map(part => part.type === "text" ? part.text : "").join(""));
}
