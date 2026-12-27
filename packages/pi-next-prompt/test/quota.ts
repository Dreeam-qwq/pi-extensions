import { Invalid } from "./paired.ts";

export interface Reading {
	limitId: string;
	windowDurationMins: number;
	resetsAt: number;
	step: number;
	usedPercent: number;
}

// Select one verified Usage bucket. Never sum primary, secondary or mirrored aliases.
export function reading(input: unknown, now = Date.now() / 1000): Reading {
	const entries = Array.isArray(input) ? input : [input];
	let selected: Reading | undefined;
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") throw new Invalid("missing_reading");
		const { limitId, windowDurationMins, resetsAt, step, usedPercent, remainingPercent } = entry;
		if (typeof limitId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,49}$/i.test(limitId)
			|| !Number.isInteger(windowDurationMins) || windowDurationMins <= 0 || !Number.isInteger(resetsAt) || resetsAt <= now
			|| !Number.isFinite(step) || step <= 0 || step > 100
			|| Number.isFinite(usedPercent) === Number.isFinite(remainingPercent)) throw new Invalid("invalid_reading");
		const used = Number.isFinite(usedPercent) ? usedPercent : 100 - remainingPercent;
		if (used < 0 || used > 100) throw new Invalid("invalid_percent");
		const next = { limitId, windowDurationMins, resetsAt, step, usedPercent: used };
		if (selected && !sameWindow(selected, next)) throw new Invalid("multiple_windows");
		if (selected && selected.usedPercent !== used) throw new Invalid("conflicting_alias");
		selected = next;
	}
	if (!selected) throw new Invalid("missing_reading");
	return selected;
}

export function sameWindow(a: Reading, b: Reading) {
	return a.limitId === b.limitId && a.windowDurationMins === b.windowDurationMins && a.resetsAt === b.resetsAt && a.step === b.step;
}

export function consumed(points: Reading[]) {
	if (points.length !== 4) throw new Invalid("missing_reading");
	for (const [i, point] of points.entries()) {
		if (!sameWindow(points[0], point)) throw new Invalid("window_changed");
		if (i && point.usedPercent < points[i - 1].usedPercent) throw new Invalid("decreasing_usage");
	}
	if (points[2].usedPercent !== points[3].usedPercent) throw new Invalid("unstable_usage");
	return points[3].usedPercent - points[0].usedPercent;
}

export function contrast(z: number, a: number, b: number, nA: number, nB: number, step: number) {
	if (z !== 0) throw new Invalid("idle_drift");
	if (!Number.isInteger(nA) || nA <= 0 || nA !== nB) throw new Invalid("unequal_counts");
	if (![a, b, step].every(Number.isFinite) || step <= 0) throw new Invalid("missing_reading");
	return { aMinusZ: (a - z) / nA, bMinusZ: (b - z) / nA, bMinusA: (b - a) / nA, rounding: 2 * step / nA };
}
