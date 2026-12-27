import { PROMPT, suggestion, type Prediction } from "./prediction.ts";

// A new object for each initialized connection. The owner allocates JSON-RPC ids.
export interface Connection {
	disconnected: AbortSignal;
	request(method: string, params: object, signal?: AbortSignal): { id: number | string; result: Promise<any> };
	subscribe(listener: (method: string, params: any) => void): () => void;
}

export interface Source {
	connection: Connection;
	threadId: string;
	turnId: string;
	isCurrent(): boolean;
}

export interface Turn {
	sessionId: string;
	leafId: string;
	run: number;
	turnIndex: number;
	model: string;
}

export interface SourceQuery extends Turn {
	provide(source: Source & Turn): void;
}

const unsupported = new WeakMap<Connection, Set<string>>();

function failure(error: unknown) {
	const { code, message } = (error ?? {}) as { code?: number; message?: string };
	if (code === -32601) return "unsupported";
	if (code === 401 || code === 403 || /authenticat|unauthorized|sign in|login/i.test(message ?? "")) return "auth_failed";
	if (/latest turn|expected.*turn|stale|turn.*match/i.test(message ?? "")) return "stale_turn";
	if (/loaded source|thread.*not (found|loaded)/i.test(message ?? "")) return "no_source_thread";
	if (code === -32602 || code === -32600) return "protocol_error";
	return "rpc_error";
}

export async function predictCodex(
	mode: "codex-native" | "codex-sample", source: Source, signal: AbortSignal, timeoutMs = 15_000,
): Promise<Prediction & { sent: boolean }> {
	const { connection, threadId, turnId } = source;
	const native = mode === "codex-native";
	const method = native ? "thread/prediction/request" : "thread/sample";
	if (!threadId || !turnId) return { sent: false, status: "no_source_thread" };
	if (connection.disconnected.aborted) return { sent: false, status: "disconnected" };
	if (signal.aborted) return { sent: false, status: "cancelled" };
	if (!source.isCurrent()) return { sent: false, status: "stale_turn" };
	if (unsupported.get(connection)?.has(method)) return { sent: false, status: "unsupported" };

	const timeout = AbortSignal.timeout(timeoutMs);
	const stop = AbortSignal.any([signal, timeout, connection.disconnected]);
	let unsubscribe: (() => void) | undefined;
	let requestId: string | number | undefined;
	let onAbort: () => void;
	const stopped = new Promise<never>((_, reject) => {
		onAbort = () => reject(stop.reason);
		stop.addEventListener("abort", onAbort, { once: true });
	});
	try {
		// Install before sending: completion can arrive even before the empty acknowledgement.
		const terminal = new Promise<any>(resolve => {
			if (native) unsubscribe = connection.subscribe((name, params) => {
				if (name === "thread/prediction/updated" && params?.threadId === threadId && params.sourceTurnId === turnId) {
					resolve(params.result);
				}
			});
		});
		const call = connection.request(method, native
			? { threadId, sourceTurnId: turnId }
			: { threadId, expectedTurnId: turnId, prompt: PROMPT, allowInProgressTurn: false }, stop);
		requestId = call.id;
		const reply = await Promise.race([call.result, stopped]);
		if (!reply || typeof reply !== "object" || Array.isArray(reply)) return { sent: true, status: "protocol_error" };
		const result = native ? await Promise.race([terminal, stopped]) : reply;
		if (!source.isCurrent()) return { sent: true, status: "stale_turn" };
		if (native && result?.type !== "completed") return { sent: true, status: result?.type === "failed" ? "failed" : "protocol_error" };
		if (!native) {
			if (!result.sourceTurnId || !result.responseId) return { sent: true, status: "protocol_error" };
			if (result.sourceTurnId !== turnId) return { sent: true, status: "stale_turn" };
			if (result.toolCalls?.length || result.toolCall) return { sent: true, status: "filtered" };
		}
		return { sent: true, ...suggestion(result.text) };
	} catch (error) {
		const status = connection.disconnected.aborted ? "disconnected" : signal.aborted ? "cancelled" : timeout.aborted ? "timeout" : failure(error);
		if (status === "unsupported") {
			const methods = unsupported.get(connection) ?? new Set();
			methods.add(method);
			unsupported.set(connection, methods);
		}
		if (!native && requestId !== undefined && (status === "cancelled" || status === "timeout")) {
			try {
				void connection.request("thread/sample/cancel", { requestId }).result.catch(() => {});
			} catch { /* the connection may have already closed */ }
		}
		return { sent: requestId !== undefined, status };
	} finally {
		unsubscribe?.();
		stop.removeEventListener("abort", onAbort!);
	}
}
