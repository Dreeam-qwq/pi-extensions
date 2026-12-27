import assert from "node:assert/strict";
import { test } from "node:test";
import { consumed, contrast, reading } from "./quota.ts";

const meter = { limitId: "subscription", windowDurationMins: 10080, resetsAt: 2100000000, step: 1 };
const at = (usedPercent: number) => ({ ...meter, usedPercent });

test("Usage requires a real window and one reading; aliases aren't added", () => {
	for (const value of [undefined, [], meter, { ...meter, usedPercent: null }, { ...at(1), step: null },
		{ ...at(1), resetsAt: 1 }, { ...at(1), remainingPercent: 99 }, [at(1), at(2)], [at(1), { ...at(1), windowDurationMins: 300 }]]) {
		assert.throws(() => reading(value));
	}
	assert.deepEqual(reading([at(5), { ...meter, remainingPercent: 95 }]), at(5));
	assert.equal(consumed([at(30), at(30), at(31), at(31)]), 1);
	assert.throws(() => consumed([at(1), at(1), at(1)]));
	assert.throws(() => consumed([at(1), at(1), at(2), at(3)]));
	assert.throws(() => consumed([at(1), at(1), at(1), { ...at(1), resetsAt: 2100000001 }]));
	assert.throws(() => consumed([at(1), at(1), at(1), { ...at(1), limitId: "other" }]));
});

test("rounding uses calls per batch, not number of orders", () => {
	assert.deepEqual(contrast(0, 1, 1, 10, 10, 1), { aMinusZ: 0.1, bMinusZ: 0.1, bMinusA: 0, rounding: 0.2 });
	assert.equal(contrast(0, 3, 1, 1, 1, 1).bMinusA, -2);
	for (const pair of [[0, 0], [1, 0], [1, 2]]) assert.throws(() => contrast(0, 1, 1, pair[0], pair[1], 1));
	assert.throws(() => contrast(1, 1, 1, 1, 1, 1));
});
