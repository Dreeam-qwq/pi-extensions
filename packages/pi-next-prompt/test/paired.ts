import { isDeepStrictEqual } from "node:util";
import { zstdDecompressSync } from "node:zlib";
import { getIdentityHeaders, type AssistantMessage, type Message, type ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { predict, samePrefix, type Snapshot } from "../src/prediction.ts";

const key = "x-codex-turn-metadata";
// No mapping from a Pi session to a Codex thread/turn. Never substitute response or message ids.
const purpose = { thread_source: "composer_predictions", turn_trigger: "composer_predictions", prediction_trigger: "live" };
const reserved = [...Object.keys(purpose), "prediction_source_thread_id", "prediction_source_turn_id", "generation_trigger"];

export type Group = "main" | "A" | "B";
export type Order = "AB" | "BA";
export class Invalid extends Error {}

function metadata(value: unknown): Record<string, unknown> {
	if (value === undefined || value === null) return {};
	if (typeof value === "string") {
		try {
			const parsed = JSON.parse(value);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
		} catch { /* reject malformed metadata without printing it */ }
	}
	throw new Invalid("invalid_metadata");
}

function clean(value: unknown) {
	const fields = metadata(value);
	if (reserved.some(k => Object.hasOwn(fields, k))) throw new Invalid("metadata_conflict");
	return fields;
}

export function decode(bytes: Uint8Array, encoding: string | null) {
	if (encoding && encoding !== "zstd") throw new Invalid("unknown_encoding");
	return JSON.parse(Buffer.from(encoding ? zstdDecompressSync(bytes) : bytes).toString());
}

// Compare only in memory. Neither headers nor request bodies are part of the report.
function inspect(init: RequestInit, group: Group, model: Snapshot["model"]) {
	const headers = new Headers(init.headers);
	if (init.method !== "POST" || headers.get("originator") !== "pi" || headers.get("user-agent") !== getIdentityHeaders(model)["User-Agent"]
		|| headers.get("accept") !== "text/event-stream") throw new Invalid("identity_or_transport");
	const bytes = typeof init.body === "string" ? Buffer.from(init.body) : init.body;
	if (!(bytes instanceof Uint8Array)) throw new Invalid("unobserved_body");
	const body = decode(bytes, headers.get("content-encoding"));
	const turn = headers.get(key);
	const mirror = body.client_metadata?.[key];
	if ((turn ?? undefined) !== mirror) throw new Invalid("metadata_mismatch");
	const fields = metadata(turn);
	if (group === "B") {
		for (const [name, expected] of Object.entries(purpose)) {
			if (fields[name] !== expected) throw new Invalid("missing_metadata");
			delete fields[name];
		}
	}
	if (reserved.some(k => Object.hasOwn(fields, k))) throw new Invalid("unexpected_metadata");
	if (body.client_metadata) {
		delete body.client_metadata[key];
		if (!Object.keys(body.client_metadata).length) delete body.client_metadata;
	}
	for (const name of [key, "content-length", "authorization", "cookie", "proxy-authorization", "x-api-key"]) headers.delete(name);
	if (!headers.get("chatgpt-account-id") || !body.prompt_cache_key || body.stream !== true
		|| (body.service_tier && body.service_tier !== "default")) throw new Invalid("route_or_tier");
	return { body, headers: Object.fromEntries(headers), fields, bytes: bytes.byteLength };
}

type Base = Pick<ModelsSimpleStreamOptions, "onPayload" | "headers" | "transformHeaders">;
type Client = Pick<Snapshot, "registry" | "model">;
const task = "Briefly review merge sort vs quicksort for stable sorting. Choose one, then ask if I want tests. Use no tools.";

// One real synthetic parent, no agent loop. The only call capable of adding purpose fields
// is the B arm's fixed next-message predictor, never the parent or a user-supplied prompt.
export async function block(client: Client, order: Order, options: {
	record: (row: Record<string, unknown>) => void;
	window: (group: Group | "Z", run: () => Promise<void>) => Promise<void>;
	beforeSend: (url: string, workspace: string) => void;
	base?: Base;
}) {
	const { model, registry } = client;
	if (model.provider !== "openai-codex" || model.api !== "openai-codex-responses") throw new Invalid("wrong_provider");
	const sessionId = SessionManager.inMemory().getSessionId();
	const history: Message[] = [{ role: "user", content: task, timestamp: Date.now() }];
	const base = options.base ?? {};
	let parent: ReturnType<typeof inspect> | undefined;
	let first: ReturnType<typeof inspect> | undefined;
	let triggered = 0;
	let servedModel: string | undefined;
	const used = new Set<Group>();
	async function run(group: Group) {
		if (used.has(group)) throw new Invalid("duplicate_attempt");
		used.add(group);
		const start = Date.now();
		const predictionMetadata = group === "B";
		const row: Record<string, unknown> = {
			group, time: new Date(start).toISOString(), model: model.id, sent: false, accepted: false,
			delayMs: triggered ? start - triggered : null, result: "not_sent", fields: [], tokens: null,
		};
		let failure: string | undefined;
		let old: Record<string, unknown> = {};
		let serialized: string;
		const hooks: ModelsSimpleStreamOptions = {
			...base,
			// ModelRuntime resolves provider headers before this request-local transform.
			async transformHeaders(headers) {
				const prior = await base.transformHeaders?.(headers) ?? headers;
				const existing = Object.entries({ ...model.headers, ...prior }).filter(([name]) => name.toLowerCase() === key);
				if (existing.length > 1) throw new Invalid(failure = "duplicate_metadata");
				try { old = clean(existing[0]?.[1]); }
				catch { throw new Invalid(failure = "metadata_conflict"); }
				if (!predictionMetadata) return prior;
				serialized = JSON.stringify({ ...old, ...purpose });
				return { ...prior, [existing[0]?.[0] ?? key]: serialized };
			},
			async onPayload(payload, target) {
				const body: any = await base.onPayload?.(payload, target) ?? payload;
				try {
					if (!isDeepStrictEqual(old, clean(body.client_metadata?.[key]))) throw new Invalid("metadata_mismatch");
				} catch { throw new Invalid(failure = "metadata_mismatch"); }
				if (!predictionMetadata) return body;
				return { ...body, client_metadata: { ...body.client_metadata, [key]: serialized } };
			},
			async fetch(url, init) {
				try {
					if (row.sent || !init) throw new Invalid("duplicate_or_unobserved");
					const wire = inspect(init, group, model);
					if (wire.body.model !== model.id || wire.body.max_output_tokens !== 2000) throw new Invalid("model_or_budget_changed");
					if (parent) {
						if (!isDeepStrictEqual(parent.headers, wire.headers)) throw new Invalid("headers_changed");
						if (!samePrefix(parent.body, wire.body)) throw new Invalid("prefix_changed");
						if (first && !isDeepStrictEqual(first.body, wire.body)) throw new Invalid("body_changed");
						if (first && !isDeepStrictEqual(first.fields, wire.fields)) throw new Invalid("metadata_changed");
						row.inputEqual = first ? true : null;
						first = wire;
					} else parent = wire;
					options.beforeSend(String(url), wire.headers["chatgpt-account-id"]);
					row.piIdentity = true;
					row.requestBytes = wire.bytes;
					row.maxOutputTokens = wire.body.max_output_tokens ?? null;
					row.fields = predictionMetadata ? Object.keys(purpose) : [];
					row.sent = true;
				} catch (error) {
					failure = error instanceof Invalid ? error.message : "wire_validation_failed";
					throw error;
				}
				const response = await fetch(url, { ...init, redirect: "error" });
				row.accepted = response.ok;
				row.http = response.status;
				return response;
			},
			onProviderStreamEvent(event: any) {
				if (event.type !== "response.completed" && event.type !== "response.done") return;
				const u = event.response?.usage;
				row.responseModel = event.response?.model ?? null;
				if (u) row.tokens = {
					totalInput: u.input_tokens ?? null, cached: u.input_tokens_details?.cached_tokens ?? null,
					output: u.output_tokens ?? null, reasoning: u.output_tokens_details?.reasoning_tokens ?? null,
				};
			},
		};
		try {
			let answer: AssistantMessage;
			if (group === "main") {
				answer = await registry.streamSimple(model, { messages: [...history] }, {
					...hooks, transport: "sse", sessionId, reasoning: "low", maxTokens: 2000, maxRetries: 0, signal: AbortSignal.timeout(30_000),
				}).result();
				triggered = Date.now();
				history.push(answer);
				Object.freeze(history);
			} else {
				const result = await predict({ ...client, level: "low", sessionId, history }, "direct", new AbortController().signal, hooks);
				answer = result.answer;
				row.candidate = result.suggestion !== undefined;
			}
			if (failure) throw new Invalid(failure);
			if (!row.sent || !row.accepted || answer.stopReason !== "stop" || answer.content.some(p => p.type === "toolCall")) {
				throw new Invalid(row.http === 429 ? "rate_limited" : row.http === 401 || row.http === 403 ? "auth_failed" : "incomplete_or_rejected");
			}
			const returned = answer.responseModel ?? row.responseModel;
			if (typeof returned === "string") {
				if (servedModel && servedModel !== returned) throw new Invalid("response_model_changed");
				servedModel = returned;
			}
			if (group === "main" && !answer.content.some(p => p.type === "text" && p.text.trim())) throw new Invalid("empty_parent");
			row.result = "completed";
		} catch (error) {
			row.result = error instanceof Invalid ? error.message : error instanceof Error && error.name === "TimeoutError" ? "timeout" : "failed";
			throw new Invalid(String(row.result));
		} finally {
			options.record({ ...row, latencyMs: Date.now() - start });
		}
	}
	await options.window("main", () => run("main"));
	await options.window("Z", async () => {});
	for (const arm of order === "AB" ? ["A", "B"] as const : ["B", "A"] as const) await options.window(arm, () => run(arm));
}
