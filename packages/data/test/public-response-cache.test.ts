import { MiB, type CacheMemory } from "#/cache/CacheMemory.js";
import type { CacheRevisions } from "#/cache/CacheRevisions.js";
import {
    PublicResponseCache,
    canonicalCacheInput
} from "#/cache/PublicResponseCache.js";
import type { EndpointExecutor, EndpointResponse } from "@pomi/api-core";
import type { Request } from "express";
import assert from "node:assert/strict";
import test from "node:test";

function fixture(
    options: Partial<ConstructorParameters<typeof PublicResponseCache>[0]> = {}
) {
    let now = 0;
    let memory: CacheMemory = { available: 1024 * MiB, some: 0, full: 0 };
    let revision: CacheRevisions = {
        epoch: "epoch",
        tokens: {
            "courses": "1",
            "catalog-courses": "1",
            "catalog-programs": "1"
        }
    };
    let calls = 0;
    let serialized = 0;
    const cache = new PublicResponseCache({
        enabled: true,
        now: () => now,
        readMemory: async () => memory,
        readRevisions: async () => structuredClone(revision),
        ...options
    });
    const input: Parameters<EndpointExecutor>[0] = {
        operationId: "listCourses",
        method: "get",
        path: "/courses",
        input: { query: { page: 1 } },
        request: {} as Request,
        execute: async () => {
            calls++;
            return { status: 200, body: { name: "ação <>&", page: 1 } };
        },
        serialize: (body) => {
            serialized++;
            return Buffer.from(JSON.stringify(body));
        }
    };
    return {
        cache,
        input,
        calls: () => calls,
        serialized: () => serialized,
        setTime: (time: number) => {
            now = time;
        },
        setMemory: (value: CacheMemory) => {
            memory = value;
        },
        revision: () => revision,
        setRevision: (value: CacheRevisions) => {
            revision = value;
        },
        warm: async () => {
            await cache.sampleMemory();
            now = 60_000;
            await cache.sampleMemory();
        }
    };
}

test("reuses serialized bytes and keeps filters, page and ordering separate", async (t) => {
    const f = fixture();
    t.after(() => f.cache.dispose());
    await f.warm();
    const first = await f.cache.execute(f.input);
    const second = await f.cache.execute(f.input);
    assert.equal(first, second);
    assert.ok("kind" in first);
    assert.deepEqual(JSON.parse(first.body.toString()), {
        name: "ação <>&",
        page: 1
    });
    assert.equal(f.calls(), 1);
    assert.equal(f.serialized(), 1);
    for (const query of [
        { page: 2 },
        {
            page: 1,
            filter: [{ path: ["code"], values: ["MA111"], operator: "eq" }]
        },
        { page: 1, sort: [{ field: "code", direction: "desc" }] }
    ]) {
        await f.cache.execute({ ...f.input, input: { query } });
    }
    assert.equal(f.calls(), 4);
    assert.equal(
        canonicalCacheInput({ a: 1, b: { c: 2, d: 3 } }),
        canonicalCacheInput({ b: { d: 3, c: 2 }, a: 1 })
    );
    assert.notEqual(canonicalCacheInput([1, 2]), canonicalCacheInput([2, 1]));
});

test("coalesces simultaneous reads and detaches shared work from the first client", async (t) => {
    const f = fixture();
    t.after(() => f.cache.dispose());
    await f.warm();
    f.setMemory({ available: 200 * MiB, some: 0, full: 0 });
    await f.cache.sampleMemory();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    let calls = 0;
    let signal: AbortSignal | undefined;
    const input = {
        ...f.input,
        execute: async (value?: AbortSignal): Promise<EndpointResponse> => {
            calls++;
            signal = value;
            await gate;
            return { status: 200, body: { ok: true } };
        }
    };
    const first = f.cache.execute(input);
    const second = f.cache.execute(input);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.equal(signal?.aborted, false);
    release();
    assert.equal(await first, await second);
    assert.equal(f.cache.state().pending, 0);
    assert.equal(f.cache.state().entries, 0);
});

test("invalidates only the changed resource and clears everything on epoch change", async (t) => {
    const f = fixture();
    t.after(() => f.cache.dispose());
    await f.warm();
    await f.cache.execute(f.input);
    const catalog = {
        ...f.input,
        path: "/catalog-courses",
        operationId: "catalogList"
    };
    await f.cache.execute(catalog);
    f.setRevision({
        ...f.revision(),
        tokens: { ...f.revision().tokens, courses: "2" }
    });
    await f.cache.execute(catalog);
    assert.equal(f.calls(), 2);
    await f.cache.execute(f.input);
    assert.equal(f.calls(), 3);
    f.setRevision({ ...f.revision(), epoch: "restored-dataset" });
    await f.cache.execute(catalog);
    assert.equal(f.calls(), 4);
    assert.equal(f.cache.state().entries, 1);
});

test("does not retain responses when data changes during construction", async (t) => {
    const f = fixture();
    t.after(() => f.cache.dispose());
    await f.warm();
    const result = await f.cache.execute({
        ...f.input,
        execute: async () => {
            f.setRevision({
                ...f.revision(),
                tokens: { ...f.revision().tokens, courses: "2" }
            });
            return { status: 200, body: { ok: true } };
        }
    });
    assert.ok("kind" in result);
    assert.equal(f.cache.state().entries, 0);
});

test("does not cache errors or user effects, and releases failed builds", async (t) => {
    const f = fixture();
    t.after(() => f.cache.dispose());
    await f.warm();
    await assert.rejects(
        f.cache.execute({
            ...f.input,
            execute: async () => {
                throw new Error("db unavailable");
            }
        }),
        /db unavailable/
    );
    assert.equal(f.cache.state().pending, 0);
    for (const response of [
        { status: 500, body: {} },
        {
            status: 200,
            body: {},
            effects: [
                {
                    type: "set-cookie" as const,
                    name: "session",
                    value: "secret",
                    options: {}
                }
            ]
        }
    ]) {
        const result = await f.cache.execute({
            ...f.input,
            execute: async () => response
        });
        assert.equal(result, response);
        assert.equal(f.cache.state().entries, 0);
    }
    await f.cache.execute(f.input);
    assert.equal(f.cache.state().entries, 1);
});

test("marker failures bypass cached data and failed final checks prevent admission", async (t) => {
    let fail = false;
    let reads = 0;
    let failAt = Infinity;
    const revision: CacheRevisions = {
        epoch: "epoch",
        tokens: {
            "courses": "1",
            "catalog-courses": "1",
            "catalog-programs": "1"
        }
    };
    const f = fixture({
        readRevisions: async () => {
            reads++;
            if (fail || reads === failAt) throw new Error("offline");
            return revision;
        }
    });
    t.after(() => f.cache.dispose());
    await f.warm();
    await f.cache.execute(f.input);
    fail = true;
    const bypass = await f.cache.execute(f.input);
    assert.ok(!("kind" in bypass));
    assert.equal(f.calls(), 2);
    fail = false;
    failAt = reads + 3;
    await f.cache.execute({ ...f.input, input: { query: { page: 2 } } });
    assert.equal(f.cache.state().entries, 1);
});

test("LRU honors byte accounting, entry count, large responses and idle retention", async (t) => {
    const f = fixture({
        initialBytes: 2000,
        maximumBytes: 2000,
        maxEntries: 2,
        maxEntryBytes: 500,
        idleMs: 1000
    });
    t.after(() => f.cache.dispose());
    await f.warm();
    await f.cache.execute(f.input);
    const page2 = { ...f.input, input: { query: { page: 2 } } };
    await f.cache.execute(page2);
    await f.cache.execute(f.input);
    await f.cache.execute({ ...f.input, input: { query: { page: 3 } } });
    assert.equal(f.cache.state().entries, 2);
    assert.ok(f.cache.state().bytes <= 2000);
    await f.cache.execute(f.input);
    assert.equal(f.calls(), 3);
    await f.cache.execute(page2);
    assert.equal(f.calls(), 4);
    await f.cache.execute({
        ...f.input,
        input: { query: { page: 4 } },
        execute: async () => ({ status: 200, body: "x".repeat(501) })
    });
    assert.equal(f.cache.state().entries, 2);
    f.setTime(61_001);
    await f.cache.sampleMemory();
    assert.equal(f.cache.state().entries, 0);
});

test("sheds entries under memory pressure and recovers after ten healthy seconds", async (t) => {
    const f = fixture();
    t.after(() => f.cache.dispose());
    await f.warm();
    await f.cache.execute(f.input);
    f.setMemory({ available: 100 * MiB, some: 0, full: 0 });
    await f.cache.sampleMemory();
    assert.equal(f.cache.state().bytes, 0);
    assert.equal(f.cache.state().budget, 0);
    assert.equal(f.cache.state().admitting, false);
    await f.cache.execute(f.input);
    assert.equal(f.cache.state().entries, 0);
    f.setMemory({ available: 1024 * MiB, some: 0, full: 0 });
    f.setTime(65_000);
    await f.cache.sampleMemory();
    f.setTime(70_000);
    await f.cache.sampleMemory();
    await f.cache.execute(f.input);
    assert.equal(f.cache.state().entries, 0);
    f.setTime(75_000);
    await f.cache.sampleMemory();
    await f.cache.execute(f.input);
    assert.equal(f.cache.state().entries, 1);
});

test("disabled cache, unsupported routes, huge keys and failed memory probes preserve normal execution", async (t) => {
    const f = fixture({ enabled: false });
    t.after(() => f.cache.dispose());
    await f.cache.execute(f.input);
    await f.cache.execute(f.input);
    assert.equal(f.calls(), 2);
    const g = fixture({
        readMemory: async () => {
            throw new Error("unsupported");
        }
    });
    t.after(() => g.cache.dispose());
    await g.warm();
    await g.cache.execute(g.input);
    assert.equal(g.cache.state().entries, 0);
    const h = fixture();
    t.after(() => h.cache.dispose());
    await h.warm();
    for (const input of [
        { ...h.input, path: "/data-revisions" },
        { ...h.input, method: "post" },
        { ...h.input, input: { query: "x".repeat(8193) } }
    ])
        await h.cache.execute(input);
    assert.equal(h.cache.state().entries, 0);
    assert.equal(h.calls(), 3);
});

test("protects reused course pages from a sequential catalog load", async (t) => {
    const f = fixture({
        initialBytes: 6000,
        maximumBytes: 6000,
        maxEntries: 5
    });
    t.after(() => f.cache.dispose());
    await f.warm();
    await f.cache.execute(f.input);
    await f.cache.execute(f.input);
    for (let page = 1; page <= 20; page++) {
        await f.cache.execute({
            ...f.input,
            path: "/catalog-courses",
            operationId: "catalogList",
            input: { query: { page } }
        });
    }
    const before = f.calls();
    await f.cache.execute(f.input);
    assert.equal(f.calls(), before);
    assert.equal(
        f.cache
            .state()
            .queues.find(
                (q) => q.resource === "courses" && q.segment === "protected"
            )?.entries,
        1
    );
});

test("reports independent miss, wait, hit and bypass diagnostics", async (t) => {
    const f = fixture();
    t.after(() => f.cache.dispose());
    await f.warm();
    const outcomes: string[] = [];
    const input = {
        ...f.input,
        report: (value: { cache: string }) => outcomes.push(value.cache)
    };
    await Promise.all([f.cache.execute(input), f.cache.execute(input)]);
    await f.cache.execute(input);
    assert.deepEqual(outcomes.sort(), ["hit", "miss", "wait"]);
    const disabled = fixture({ enabled: false });
    t.after(() => disabled.cache.dispose());
    await disabled.cache.execute({ ...disabled.input, report: input.report });
    assert.equal(outcomes.at(-1), "bypass");
});

test("logs memory transitions once without repeating a steady state", async (t) => {
    const events: Record<string, unknown>[] = [];
    const f = fixture({
        logger: {
            info: (fields) => {
                events.push(fields);
            }
        }
    });
    t.after(() => f.cache.dispose());
    await f.warm();
    await f.cache.sampleMemory();
    assert.equal(events.length, 1);
    f.setMemory({ available: 100 * MiB, some: 0, full: 0 });
    await f.cache.sampleMemory();
    await f.cache.sampleMemory();
    assert.equal(events.length, 2);
    assert.equal(events[1].reason, "emergency_available");
    assert.equal(events[1].previousBudget, 192 * MiB);
    assert.equal(events[1].budget, 0);
});

test("grows before evicting a reusable entry when demand exceeds the initial budget", async (t) => {
    const f = fixture({ initialBytes: 1000, maximumBytes: 40 * MiB });
    t.after(() => f.cache.dispose());
    await f.warm();
    await f.cache.execute(f.input);
    await f.cache.execute(f.input);
    await f.cache.execute({ ...f.input, input: { query: { page: 2 } } });
    const calls = f.calls();
    assert.equal(f.cache.state().entries, 2);
    assert.ok(f.cache.state().budget > 1000);
    await f.cache.execute(f.input);
    assert.equal(f.calls(), calls);
});

test("request directives bypass construction without replacing retained data", async (t) => {
    const f = fixture();
    t.after(() => f.cache.dispose());
    await f.warm();
    const retained = await f.cache.execute(f.input);
    for (const value of [
        "no-cache",
        "No-Cache, NO-STORE",
        "max-age=0, no-cache, no-store"
    ]) {
        const reports: string[] = [];
        const direct = {
            ...f.input,
            request: { headers: { "cache-control": value } } as Request,
            report: (value: { cache: string }) => reports.push(value.cache)
        };
        await Promise.all([f.cache.execute(direct), f.cache.execute(direct)]);
        assert.deepEqual(reports, ["bypass", "bypass"]);
    }
    assert.equal(f.calls(), 7);
    assert.equal(f.serialized(), 1);
    assert.equal(await f.cache.execute(f.input), retained);
    assert.equal(f.calls(), 7);
    await f.cache.execute({
        ...f.input,
        request: {
            headers: {
                "cache-control": 'extension="no-cache,no-store", max-age=0'
            }
        } as Request
    });
    assert.equal(f.calls(), 7);
});

test("no-store alone may use existing data but never shares or retains a miss", async (t) => {
    const f = fixture();
    t.after(() => f.cache.dispose());
    await f.warm();
    const noStore = {
        ...f.input,
        request: { headers: { "cache-control": "no-store" } } as Request
    };
    await Promise.all([f.cache.execute(noStore), f.cache.execute(noStore)]);
    assert.equal(f.calls(), 2);
    assert.equal(f.cache.state().entries, 0);
    const retained = await f.cache.execute(f.input);
    assert.equal(await f.cache.execute(noStore), retained);
    assert.equal(f.calls(), 3);
});

test("direct requests do not join an in-flight cached construction", async (t) => {
    const f = fixture();
    t.after(() => f.cache.dispose());
    await f.warm();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    t.after(() => release());
    let calls = 0;
    const input = {
        ...f.input,
        execute: async () => {
            const call = ++calls;
            if (call === 1) await gate;
            return { status: 200, body: { call } };
        }
    };
    const pending = f.cache.execute(input);
    await new Promise((resolve) => setImmediate(resolve));
    for (const value of ["no-cache, no-store", "no-store"]) {
        const result = await f.cache.execute({
            ...input,
            request: { headers: { "cache-control": value } } as Request
        });
        assert.ok(!("kind" in result));
    }
    assert.equal(calls, 3);
    assert.equal(f.cache.state().pending, 1);
    release();
    const retained = await pending;
    assert.equal(await f.cache.execute(f.input), retained);
    assert.equal(calls, 3);
});
