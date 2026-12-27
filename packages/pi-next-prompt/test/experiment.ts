import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { ModelRuntime, VERSION } from "@earendil-works/pi-coding-agent";
import { loopback, modelId } from "./loopback.ts";
import { block, Invalid, type Group } from "./paired.ts";
import { consumed, contrast, reading, sameWindow, type Reading } from "./quota.ts";

const { values } = parseArgs({ options: { live: { type: "boolean" }, out: { type: "string" } } });
const live = values.live === true;
const source = live ? "subscription" : "loopback";
const dir = values.out ?? (live ? "live-results" : "offline-results");
mkdirSync(dir, { recursive: true });
const runs = join(dir, "runs.jsonl");
const csv = join(dir, "quota.csv");
writeFileSync(runs, "", { flag: "wx" });
writeFileSync(csv, "source,block,order,group,start,end,limitId,windowMins,resetsAt,step,before,t30,t90,t180,sent,reason\n", { flag: "wx" });
let index = 0;
let order = "";
let sends = 0;
let workspace: string | undefined;
let boundary: Reading | undefined;
let terminal: ReturnType<typeof createInterface> | undefined;
const estimates: ReturnType<typeof contrast>[] = [];
function log(data: object) {
	appendFileSync(runs, JSON.stringify({ source, block: index, order, pi: VERSION, ...data }) + "\n");
}
function reason(e: unknown) { return e instanceof Invalid ? e.message : "driver_error"; }
function quota(group: string, start: string, points: Reading[], sent: number, invalid: string) {
	const m = points[0];
	appendFileSync(csv, [source, index, order, group, start, new Date().toISOString(), m?.limitId, m?.windowDurationMins,
		m?.resetsAt, m?.step, ...[0, 1, 2, 3].map(i => points[i]?.usedPercent), sent, invalid].join(",") + "\n");
}

async function capture(label: string): Promise<Reading> {
	const input = await terminal!.question(label + " · Usage JSON (blank to stop): ", { signal: AbortSignal.timeout(30_000) });
	if (!input.trim()) throw new Invalid("operator_stop");
	let point: Reading;
	try { point = reading(JSON.parse(input)); }
	catch { throw new Invalid("missing_or_invalid_reading"); }
	if (boundary && !sameWindow(boundary, point)) throw new Invalid("window_changed");
	if (point.usedPercent >= 95 || point.resetsAt <= Date.now() / 1000 + 240) throw new Invalid("limit_or_reset_near");
	return point;
}

async function run() {
	let runtime: ModelRuntime | undefined;
	let fake: Awaited<ReturnType<typeof loopback>> | undefined;
	try {
		if (live) {
			runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false });
			if (!runtime.isUsingOAuth("openai-codex") || !runtime.isUsingSubscription("openai-codex")) throw new Invalid("no_openai_codex_subscription");
			if (!process.stdin.isTTY) throw new Invalid("usage_confirmation_required");
			terminal = createInterface({ input: process.stdin, output: process.stdout });
			const ok = await terminal.question("Verify matching account/workspace and subscription Usage (not an app cap), no paid fallback, other clients paused. Up to 6 calls. Type VERIFIED: ");
			if (ok !== "VERIFIED") throw new Invalid("unverified_usage");
		} else fake = await loopback();
		const client = fake ?? { registry: runtime!, model: runtime!.getModel("openai-codex", modelId)! };
		if (!client.model?.id) throw new Invalid("missing_model");

		for (const sequence of ["AB", "BA"] as const) {
			order = sequence;
			index++;
			if (sends + 3 > 6) throw new Invalid("budget");
			const deltas: Partial<Record<Group | "Z", number>> = {};
			const counts = { A: 0, B: 0 };
			let startSlot = 0;
			await block(client, sequence, {
				record: log,
				beforeSend(url, account) {
					if (fake) fake.beforeSend(url);
					else if (url !== "https://chatgpt.com/backend-api/codex/responses"
						|| !runtime!.isUsingSubscription("openai-codex")) throw new Invalid("unexpected_route");
					if (workspace !== undefined && workspace !== account) throw new Invalid("account_changed");
					workspace = account;
					if (++sends > 6) throw new Invalid("budget");
				},
				async window(group, action) {
					const before = sends;
					const points: Reading[] = [];
					let invalid = live ? "" : "offline_no_meter";
					let start = new Date().toISOString();
					try {
						if (live) {
							if (group === "main") {
								const latest = await capture(order + " before main");
								if (boundary && boundary.usedPercent !== latest.usedPercent) throw new Invalid("background_drift");
								boundary = latest;
								startSlot = Date.now();
							}
							points.push(boundary!);
							if (Date.now() > startSlot + 1000) throw new Invalid("missed_boundary");
							await sleep(Math.max(0, startSlot - Date.now()));
							start = new Date().toISOString();
						}
						if (group === "Z") log({ group, time: start, sent: false, result: live ? "idle" : "simulated_idle" });
						await action();
						if (!live) return;
						// Each arm gets a 30s request slot, then identical 30/90/180s observation points.
						for (const seconds of [30, 90, 180]) {
							const at = startSlot + (30 + seconds) * 1000;
							if (Date.now() > at + 1000) throw new Invalid("missed_boundary");
							await sleep(Math.max(0, at - Date.now()));
							const point = await capture(order + " " + group + " +" + seconds);
							points.push(point);
							if (point.usedPercent - points[0].usedPercent > 1) throw new Invalid("unexpected_debit");
						}
						deltas[group] = consumed(points);
						if (group === "Z" && deltas.Z !== 0) throw new Invalid("idle_drift");
						if (group === "A" || group === "B") counts[group] = sends - before;
						boundary = points[3];
						startSlot += 240_000;
					} catch (e) {
						invalid = reason(e);
						throw e;
					} finally { quota(group, start, points, sends - before, invalid); }
				},
			});
			if (live) {
				const estimate = contrast(deltas.Z!, deltas.A!, deltas.B!, counts.A, counts.B, boundary!.step);
				estimates.push(estimate);
				log({ result: "paired", ...estimate });
			}
		}
		if (estimates.length === 2) {
			const [a, b] = estimates;
			log({ result: "combined", order: "both", aMinusZ: (a.aMinusZ + b.aMinusZ) / 2,
				bMinusZ: (a.bMinusZ + b.bMinusZ) / 2, bMinusA: (a.bMinusA + b.bMinusA) / 2, rounding: a.rounding });
		}
		console.log(source, sends, "requests;", estimates.length, "metered pairs");
	} catch (error) {
		const invalid = reason(error);
		const time = new Date().toISOString();
		log({ time, result: "invalid", reason: invalid, requests: sends });
		if (!index) quota("preflight", time, [], sends, invalid);
		console.error(source, invalid, "requests:", sends);
		process.exitCode = 1;
	} finally {
		terminal?.close();
		runtime?.dispose();
		fake?.close();
	}
}

await run();
