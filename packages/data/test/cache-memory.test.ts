import {
    CacheMemoryBudget,
    MiB,
    parseCacheMemory,
    readCacheMemory
} from "#/cache/CacheMemory.js";
import assert from "node:assert/strict";
import test from "node:test";

const healthy = { available: 1024 * MiB, some: 0, full: 0 };
test("reads available rather than free memory and requires PSI", () => {
    assert.deepEqual(
        parseCacheMemory(
            "MemFree: 1 kB\nMemAvailable: 524288 kB\n",
            "some avg10=0.20 avg60=0.01\nfull avg10=0.05 avg60=0.00\n"
        ),
        { available: 512 * MiB, some: 0.2, full: 0.05 }
    );
    assert.throws(() => parseCacheMemory("MemFree: 1 kB", ""));
});
test("grows on demand before eviction with a fresh sample and preserves the reserve", () => {
    const budget = new CacheMemoryBudget(512 * MiB);
    budget.evaluate(healthy, 0, 0);
    assert.equal(budget.budget, 192 * MiB);
    budget.grow(193 * MiB, 192 * MiB, 5000);
    assert.equal(budget.budget, 224 * MiB);
    budget.grow(300 * MiB, 224 * MiB, 10001);
    assert.equal(budget.budget, 224 * MiB);
    budget.evaluate({ ...healthy, available: 400 * MiB }, 224 * MiB, 15000);
    budget.grow(300 * MiB, 224 * MiB, 15000);
    assert.equal(budget.budget, 240 * MiB);
    assert.equal(new CacheMemoryBudget(64 * MiB).budget, 64 * MiB);
});
test("sustained PSI cuts 25 percent with cooldown and recovers after ten healthy seconds", () => {
    const budget = new CacheMemoryBudget(512 * MiB);
    const pressure = { ...healthy, some: 5 };
    budget.evaluate(pressure, 0, 0);
    budget.evaluate(pressure, 0, 5000);
    assert.equal(budget.admitting, true);
    assert.equal(budget.budget, 192 * MiB);
    budget.evaluate(pressure, 0, 10000);
    assert.equal(budget.budget, 144 * MiB);
    assert.equal(budget.admitting, false);
    budget.evaluate(pressure, 0, 15000);
    assert.equal(budget.budget, 144 * MiB);
    budget.evaluate(healthy, 0, 20000);
    budget.evaluate(healthy, 0, 25000);
    assert.equal(budget.admitting, false);
    budget.evaluate(healthy, 0, 30000);
    assert.equal(budget.admitting, true);
});
test("available memory boundaries and failed-probe grace preserve hits while stopping unsafe allocations", () => {
    const budget = new CacheMemoryBudget(512 * MiB);
    budget.evaluate(healthy, 192 * MiB, 0);
    budget.evaluate({ ...healthy, available: 300 * MiB }, 192 * MiB, 5000);
    assert.equal(budget.admitting, true);
    assert.equal(budget.grow(200 * MiB, 192 * MiB, 5000), undefined);
    budget.evaluate(undefined, 192 * MiB, 10000, "ENOENT");
    assert.equal(budget.canAdmit(35000), true);
    budget.evaluate(undefined, 192 * MiB, 35001);
    assert.equal(budget.canAdmit(35001), false);
    budget.evaluate({ ...healthy, available: 200 * MiB }, 192 * MiB, 40000);
    assert.equal(budget.budget, 136 * MiB);
    assert.equal(budget.admitting, false);
    budget.evaluate({ ...healthy, available: 127 * MiB }, 136 * MiB, 45000);
    assert.equal(budget.budget, 0);
});

function memoryFiles(files: Record<string, string>) {
    return async (path: string) => {
        if (path in files) return files[path];
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
    };
}
const procFiles = {
    "/proc/meminfo": "MemAvailable: 1048576 kB\n",
    "/proc/pressure/memory": "some avg10=0.00\nfull avg10=0.00\n"
};
test("v2 limits include the visible ancestor with the smallest headroom", async () => {
    const memory = await readCacheMemory(
        memoryFiles({
            ...procFiles,
            "/proc/self/cgroup": "0::/parent/api\n",
            "/sys/fs/cgroup/memory.max": "max",
            "/sys/fs/cgroup/memory.current": "0",
            "/sys/fs/cgroup/parent/memory.max": String(900 * MiB),
            "/sys/fs/cgroup/parent/memory.current": String(700 * MiB),
            "/sys/fs/cgroup/parent/api/memory.max": String(800 * MiB),
            "/sys/fs/cgroup/parent/api/memory.current": String(300 * MiB)
        })
    );
    assert.equal(memory.available, 200 * MiB);
});
test("v1 and namespaced cgroups respect limits and fail closed on unreadable indicators", async () => {
    const memory = await readCacheMemory(
        memoryFiles({
            ...procFiles,
            "/proc/self/cgroup": "5:memory:/api\n",
            "/sys/fs/cgroup/memory/memory.limit_in_bytes": String(900 * MiB),
            "/sys/fs/cgroup/memory/memory.usage_in_bytes": String(100 * MiB),
            "/sys/fs/cgroup/memory/api/memory.limit_in_bytes": String(
                800 * MiB
            ),
            "/sys/fs/cgroup/memory/api/memory.usage_in_bytes": String(600 * MiB)
        })
    );
    assert.equal(memory.available, 200 * MiB);
    const namespaced = await readCacheMemory(
        memoryFiles({
            ...procFiles,
            "/proc/self/cgroup": "0::/../../docker/api\n",
            "/sys/fs/cgroup/memory.max": "max",
            "/sys/fs/cgroup/memory.current": "0"
        })
    );
    assert.equal(namespaced.available, 1024 * MiB);
    await assert.rejects(
        readCacheMemory(
            memoryFiles({ ...procFiles, "/proc/self/cgroup": "0::/\n" })
        ),
        /indicators unavailable/
    );
});
