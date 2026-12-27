import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Connection } from "../src/codex.ts";

export const task = "Compare merge sort and quicksort for stable sorting. Pick one briefly and ask if I want tests. Do not use tools or change files.";
export const followUp = "Name one edge case in one sentence. Do not use tools.";

// Only the test driver owns a subprocess. The extension borrows the host's connection.
export async function appServer(bin: string, port: number) {
	const cwd = mkdtempSync(join(tmpdir(), "next-prompt-"));
	writeFileSync(join(cwd, "config.toml"), `
model = "gpt-5.4"
model_provider = "loopback"
web_search = "disabled"
check_for_update_on_startup = false
[features]
shell_tool = false
shell_snapshot = false
plugins = false
multi_agent = false
memories = false
[model_providers.loopback]
name = "Loopback"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`);
	const child = spawn(bin, ["app-server", "--stdio"], {
		cwd,
		env: { HOME: cwd, CODEX_HOME: cwd, TMPDIR: cwd, PATH: dirname(process.execPath) + ":/usr/bin:/bin", NO_PROXY: "127.0.0.1" },
	});
	const closed = new AbortController();
	const requests = new Map<number, (msg: any) => void>();
	const listeners = new Set<(method: string, params: any) => void>();
	let sequence = 0;
	child.stderr.resume();
	child.stdin.on("error", () => closed.abort());
	child.on("error", () => closed.abort());
	child.on("exit", () => closed.abort());
	const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
	const send = (msg: unknown) => child.stdin.write(JSON.stringify(msg) + "\n");
	createInterface({ input: child.stdout }).on("line", line => {
		const msg = JSON.parse(line);
		if (!msg.method) requests.get(msg.id)?.(msg);
		else if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: "No external tools" } });
		else for (const listener of listeners) listener(msg.method, msg.params);
	});

	const connection: Connection = {
		disconnected: closed.signal,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		request(method, params, signal) {
			const id = ++sequence;
			const stop = AbortSignal.any([closed.signal, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
			const result = new Promise<any>((resolve, reject) => {
				stop.throwIfAborted();
				const abort = () => {
					requests.delete(id);
					reject(stop.reason);
				};
				stop.addEventListener("abort", abort, { once: true });
				requests.set(id, msg => {
					requests.delete(id);
					stop.removeEventListener("abort", abort);
					if (msg.error) reject(msg.error);
					else resolve(msg.result);
				});
				send({ id, method, params });
			});
			return { id, result };
		},
	};
	const rpc = (method: string, params: object) => connection.request(method, params).result;
	async function close() {
		child.stdin.end();
		const kill = setTimeout(() => child.kill("SIGKILL"), 2000);
		await exited;
		clearTimeout(kill);
		rmSync(cwd, { recursive: true, force: true });
	}
	try {
		await rpc("initialize", { clientInfo: { name: "pi-next-prompt-test", version: "0.1.7" }, capabilities: { experimentalApi: true } });
		send({ method: "initialized" });
	} catch (error) {
		await close();
		throw error;
	}

	async function start() {
		const result = await rpc("thread/start", {
			cwd, approvalPolicy: "never", sandbox: "read-only", environments: [], ephemeral: false, allowProviderModelFallback: false,
			baseInstructions: "Only answer the synthetic question. Never use tools.", dynamicTools: [],
		});
		return result.thread.id as string;
	}
	async function turn(threadId: string, text: string) {
		const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(30_000)]);
		let off: () => void;
		const done = new Promise<any>(resolve => {
			off = connection.subscribe((method, params) => {
				if (method === "turn/completed" && params.threadId === threadId) resolve(params.turn);
			});
			signal.addEventListener("abort", () => resolve(undefined), { once: true });
		});
		try {
			const { turn } = await rpc("turn/start", { threadId, input: [{ type: "text", text }], effort: "low" });
			const final = await done;
			signal.throwIfAborted();
			if (turn.id !== final.id || final.status !== "completed") throw new Error("main_turn_failed");
			return final.id as string;
		} finally {
			off!();
		}
	}
	return { start, turn, connection, rpc, close };
}
