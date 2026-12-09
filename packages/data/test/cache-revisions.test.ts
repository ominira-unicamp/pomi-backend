import { createCacheRevisionReader } from "#/cache/CacheRevisions.js";
import type { PrismaClient } from "@pomi/db";
import assert from "node:assert/strict";
import test from "node:test";

function fixture() {
    let now = 0;
    let reads = 0;
    let fail = false;
    let initialized = true;
    let epoch = "epoch";
    const revisions = [
        { resource: "courses", scopeId: 0, revision: 9007199254740993n },
        { resource: "catalog-courses", scopeId: 35, revision: 1n },
        { resource: "catalog-programs", scopeId: 35, revision: 1n }
    ];
    const tx = {
        dataRevisionState: {
            findUniqueOrThrow: async () => ({
                datasetEpoch: epoch,
                publicationsInitialized: initialized
            })
        },
        dataResourceRevision: {
            findMany: async () => {
                reads++;
                if (fail) throw new Error("offline");
                return revisions;
            }
        }
    };
    const prisma = {
        $transaction: async (run: (value: typeof tx) => unknown) => run(tx)
    } as unknown as PrismaClient;
    return {
        read: createCacheRevisionReader(prisma, () => now),
        reads: () => reads,
        revisions,
        setTime: (value: number) => {
            now = value;
        },
        setFail: (value: boolean) => {
            fail = value;
        },
        setInitialized: (value: boolean) => {
            initialized = value;
        },
        setEpoch: (value: string) => {
            epoch = value;
        }
    };
}

test("revision checks expire after thirty seconds without sliding on hits", async () => {
    const f = fixture();
    const before = await f.read();
    assert.match(before.tokens.courses, /9007199254740993/);
    f.revisions[0].revision++;
    f.setTime(29_999);
    assert.equal(await f.read(), before);
    f.setTime(30_000);
    const after = await f.read();
    assert.notEqual(after.tokens.courses, before.tokens.courses);
    assert.equal(f.reads(), 2);
});
test("forced checks observe raw generations without consulting published heads", async () => {
    const f = fixture();
    const before = await f.read();
    f.revisions[1].revision++;
    const after = await f.read(true);
    assert.notEqual(
        after.tokens["catalog-courses"],
        before.tokens["catalog-courses"]
    );
    assert.equal(after.tokens.courses, before.tokens.courses);
    assert.equal(await f.read(), after);
    f.setEpoch("restored");
    assert.equal((await f.read(true)).epoch, "restored");
});
test("failed refreshes discard the marker and concurrent refreshes coalesce", async () => {
    const f = fixture();
    await Promise.all([f.read(), f.read(), f.read()]);
    assert.equal(f.reads(), 1);
    f.setFail(true);
    await assert.rejects(f.read(true), /offline/);
    await assert.rejects(f.read(), /offline/);
    f.setFail(false);
    await f.read();
    assert.equal(f.reads(), 4);
    f.setInitialized(false);
    await assert.rejects(f.read(true), /not initialized/);
});
test("a force check after a load is a new read even while another read is pending", async () => {
    const f = fixture();
    await Promise.all([f.read(true), f.read(true)]);
    assert.equal(f.reads(), 2);
    f.revisions.shift();
    await assert.rejects(f.read(true), /Global course revision/);
});
