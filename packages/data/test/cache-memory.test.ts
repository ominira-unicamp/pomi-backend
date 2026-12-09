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
test("grows only after a healthy minute, on demand, and within reserve and ceiling", () => {
    const budget = new CacheMemoryBudget(80 * MiB);
    budget.evaluate(healthy, 0, true, 0);
    assert.equal(budget.budget, 64 * MiB);
    budget.evaluate(healthy, 64 * MiB, false, 60_000);
    assert.equal(budget.budget, 64 * MiB);
    budget.evaluate(
        { ...healthy, available: 520 * MiB },
        64 * MiB,
        true,
        65_000
    );
    assert.equal(budget.budget, 64 * MiB);
    budget.evaluate(healthy, 64 * MiB, true, 70_000);
    assert.equal(budget.budget, 80 * MiB);
    budget.evaluate(healthy, 80 * MiB, true, 75_000);
    assert.equal(budget.budget, 80 * MiB);
});
test("PSI halves the budget, low headroom shrinks it, and failed probes stop admissions", () => {
    const budget = new CacheMemoryBudget(256 * MiB);
    budget.evaluate(healthy, 64 * MiB, false, 0);
    budget.evaluate(healthy, 64 * MiB, false, 60_000);
    assert.equal(budget.admitting, true);
    budget.evaluate({ ...healthy, full: 0.1 }, 64 * MiB, false, 65_000);
    assert.equal(budget.budget, 32 * MiB);
    assert.equal(budget.admitting, false);
    budget.evaluate(healthy, 0, false, 70_000);
    budget.evaluate(healthy, 0, false, 129_999);
    assert.equal(budget.admitting, false);
    budget.evaluate(healthy, 0, false, 130_000);
    assert.equal(budget.admitting, true);
    budget.evaluate(undefined, 0, true, 135_000);
    assert.equal(budget.admitting, false);
    budget.evaluate(
        { ...healthy, available: 480 * MiB },
        16 * MiB,
        false,
        140_000
    );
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
