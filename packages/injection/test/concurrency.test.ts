import assert from "node:assert/strict";
import test from "node:test";
import { mapWithConcurrency } from "../src/concurrency.js";

test("waits for in-flight writes after a failure and stops assigning new work", async () => {
    let fail!: () => void;
    let finish!: () => void;
    const failure = new Promise<void>((resolve) => {
        fail = resolve;
    });
    const inFlight = new Promise<void>((resolve) => {
        finish = resolve;
    });
    const started: number[] = [];
    const committed: number[] = [];
    const expected = new Error("First operation failed");
    let settled = false;
    const result = mapWithConcurrency([1, 2, 3], 2, async (value) => {
        started.push(value);
        if (value === 1) {
            await failure;
            throw expected;
        }
        await inFlight;
        committed.push(value);
        return value;
    });
    void result.catch(() => {
        settled = true;
    });
    fail();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.deepEqual(started, [1, 2]);
    finish();
    await assert.rejects(result, (error) => error === expected);
    assert.deepEqual(committed, [2]);
});

test("retains result order with bounded concurrent operations", async () => {
    let active = 0;
    let maximum = 0;
    const results = await mapWithConcurrency([1, 2, 3, 4], 2, async (value) => {
        maximum = Math.max(maximum, ++active);
        await new Promise<void>((resolve) => setImmediate(resolve));
        active -= 1;
        return value * 2;
    });
    assert.equal(maximum, 2);
    assert.deepEqual(results, [2, 4, 6, 8]);
});
