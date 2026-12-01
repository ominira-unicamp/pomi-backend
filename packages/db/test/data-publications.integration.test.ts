import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Prisma, PrismaClient } from "../prisma/generated/client.js";
import { createDatabaseClient } from "../src/PrismaClient.js";
import {
    ensureDataPublicationBatch,
    initializeDataPublications,
    publishDataRevision,
    reconcileDataPublicationBatches,
    recoverDataPublicationBatch
} from "../src/dataPublications.js";
import { verifyDataRevision } from "../src/dataRevisionHash.js";
import { installDataRevisions } from "../src/dataRevisions.js";
async function withAuditTransaction<T>(
    db: PrismaClient,
    context: object,
    operation: (tx: Prisma.TransactionClient) => Promise<T>
) {
    return db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('pomi.audit_context', ${JSON.stringify(context)}, true)`;
        return operation(tx);
    });
}

const url = process.env.POMI_REVISIONS_TEST_DATABASE_URL;
test(
    "publication hashes, batches, concurrency and recovery",
    { skip: !url },
    async (t) => {
        const db = createDatabaseClient(url!, { max: 8 });
        try {
            await installDataRevisions(db);
            const suffix = randomUUID().slice(0, 8);
            const unit = await db.unit.create({
                data: { code: `PUB-${suffix}`, name: "Publication" }
            });
            const course = await db.course.create({
                data: {
                    code: `P${suffix}`,
                    name: "Original",
                    credits: 4,
                    unitId: unit.id
                }
            });
            await initializeDataPublications(db);
            const head = () =>
                db.dataResourcePublicationHead.findUniqueOrThrow({
                    where: {
                        resource_scopeId: { resource: "courses", scopeId: 0 }
                    }
                });
            await publishDataRevision(db, "courses", 0);
            await t.test(
                "5000 changed rows do not publish or hash until explicit publication",
                async () => {
                    const before = await head();
                    const count = await db.dataResourcePublication.count();
                    await db.$executeRaw`INSERT INTO data."Course" (code,name,credits,"unitId") SELECT ${suffix} || '-' || n::text,'Bulk',4,${unit.id} FROM generate_series(1,5000) n`;
                    assert.equal((await head()).revision, before.revision);
                    assert.equal(
                        await db.dataResourcePublication.count(),
                        count
                    );
                    assert.equal(
                        (await verifyDataRevision(db, "courses", 0)).result,
                        "PENDING"
                    );
                    const published = await publishDataRevision(
                        db,
                        "courses",
                        0
                    );
                    assert.equal(published.revision, before.revision + 1n);
                    assert.notEqual(published.contentHash, before.contentHash);
                    assert.equal(
                        (await verifyDataRevision(db, "courses", 0)).result,
                        "MATCH"
                    );
                }
            );
            await t.test(
                "same final content and rollback keep public revision",
                async () => {
                    const before = await head();
                    await db.course.update({
                        where: { id: course.id },
                        data: { name: "Temporary" }
                    });
                    await db.course.update({
                        where: { id: course.id },
                        data: { name: "Original" }
                    });
                    assert.equal(
                        (await publishDataRevision(db, "courses", 0)).revision,
                        before.revision
                    );
                    await assert.rejects(
                        db.$transaction(async (tx) => {
                            await tx.course.update({
                                where: { id: course.id },
                                data: { name: "Rollback" }
                            });
                            throw new Error("rollback");
                        })
                    );
                    assert.equal(
                        (await verifyDataRevision(db, "courses", 0)).result,
                        "MATCH"
                    );
                }
            );
            await t.test(
                "concurrent publishers create one immutable publication",
                async () => {
                    const before = await head();
                    await db.course.update({
                        where: { id: course.id },
                        data: { name: "Concurrent" }
                    });
                    const results = await Promise.all(
                        Array.from({ length: 8 }, () =>
                            publishDataRevision(db, "courses", 0)
                        )
                    );
                    assert.ok(
                        results.every(
                            (r) => r.revision === before.revision + 1n
                        )
                    );
                    assert.equal(
                        await db.dataResourcePublication.count({
                            where: {
                                datasetEpoch: before.datasetEpoch,
                                resource: "courses",
                                scopeId: 0,
                                revision: before.revision + 1n
                            }
                        }),
                        1
                    );
                }
            );
            await t.test(
                "commits during calculation stay pending and stale publishers cannot replace newer hashes",
                async () => {
                    let afterObservation: (() => Promise<void>) | undefined;
                    const intercepted = new Proxy(db, {
                        get(target, property) {
                            if (property !== "$transaction")
                                return Reflect.get(target, property);
                            return async (
                                callback: Parameters<typeof db.$transaction>[0],
                                options?: { isolationLevel?: string }
                            ) => {
                                const result = await db.$transaction(
                                    callback as never,
                                    options as never
                                );
                                if (
                                    options?.isolationLevel ===
                                        "RepeatableRead" &&
                                    afterObservation
                                ) {
                                    const hook = afterObservation;
                                    afterObservation = undefined;
                                    await hook();
                                }
                                return result;
                            };
                        }
                    });
                    await db.course.update({
                        where: { id: course.id },
                        data: { name: "Observed" }
                    });
                    afterObservation = async () => {
                        await db.course.update({
                            where: { id: course.id },
                            data: { name: "After observation" }
                        });
                    };
                    const stale = await publishDataRevision(
                        intercepted,
                        "courses",
                        0
                    );
                    assert.equal(
                        (await verifyDataRevision(db, "courses", 0)).result,
                        "PENDING"
                    );
                    const current = await publishDataRevision(db, "courses", 0);
                    assert.equal(current.revision, stale.revision + 1n);
                    await db.course.update({
                        where: { id: course.id },
                        data: { name: "Older publisher" }
                    });
                    afterObservation = async () => {
                        await db.course.update({
                            where: { id: course.id },
                            data: { name: "Newer publisher" }
                        });
                        await publishDataRevision(db, "courses", 0);
                    };
                    const older = await publishDataRevision(
                        intercepted,
                        "courses",
                        0
                    );
                    assert.equal(older.contentHash, (await head()).contentHash);
                    assert.equal(
                        (await verifyDataRevision(db, "courses", 0)).result,
                        "MATCH"
                    );
                }
            );
            await t.test(
                "failed publication preserves the previous hash and retries safely",
                async () => {
                    await db.course.update({
                        where: { id: course.id },
                        data: { name: "Retry publication" }
                    });
                    const before = await head();
                    const failing = new Proxy(db, {
                        get(target, property) {
                            if (property !== "$transaction")
                                return Reflect.get(target, property);
                            return (
                                callback: Parameters<typeof db.$transaction>[0],
                                options?: { isolationLevel?: string }
                            ) => {
                                if (!options)
                                    throw new Error(
                                        "Simulated failure before save"
                                    );
                                return db.$transaction(
                                    callback as never,
                                    options as never
                                );
                            };
                        }
                    });
                    await assert.rejects(
                        publishDataRevision(failing, "courses", 0),
                        /Simulated failure/
                    );
                    assert.equal(
                        (await head()).contentHash,
                        before.contentHash
                    );
                    assert.equal(
                        (await verifyDataRevision(db, "courses", 0)).result,
                        "PENDING"
                    );
                    await publishDataRevision(db, "courses", 0);
                    assert.equal(
                        (await verifyDataRevision(db, "courses", 0)).result,
                        "MATCH"
                    );
                }
            );
            await t.test(
                "root expansion completion waits for all partitions, including failures",
                async () => {
                    const root = await db.jobRequest.create({
                        data: {
                            id: `pub-${suffix}`,
                            type: "INJECTION",
                            trigger: "MANUAL",
                            name: "academic-data",
                            status: "SUCCEEDED"
                        }
                    });
                    const first = await db.jobRequest.create({
                        data: {
                            type: "INJECTION",
                            trigger: "MANUAL",
                            name: "academic-data",
                            parentJobId: root.id,
                            partitionKey: "2027-1-IC",
                            status: "RUNNING"
                        }
                    });
                    const second = await db.jobRequest.create({
                        data: {
                            type: "INJECTION",
                            trigger: "MANUAL",
                            name: "academic-data",
                            parentJobId: root.id,
                            partitionKey: "2027-1-IMECC",
                            status: "QUEUED"
                        }
                    });
                    const batch = await ensureDataPublicationBatch(
                        db,
                        first.id
                    );
                    assert.equal(
                        (await ensureDataPublicationBatch(db, second.id)).id,
                        batch.id
                    );
                    const context = {
                        source: "injection" as const,
                        injectionName: "academic-data",
                        runId: randomUUID(),
                        mode: "all" as const,
                        publicationBatchId: batch.id
                    };
                    await withAuditTransaction(db, context, (tx) =>
                        tx.course.update({
                            where: { id: course.id },
                            data: { name: "First partition" }
                        })
                    );
                    const period = await withAuditTransaction(
                        db,
                        context,
                        (tx) =>
                            tx.studyPeriod.create({
                                data: {
                                    year:
                                        100000 +
                                        Math.floor(Math.random() * 100000000),
                                    yearPeriod: "FIRST_SEMESTER",
                                    startDate: new Date("2027-03-01")
                                }
                            })
                    );
                    const room = await db.room.create({
                        data: { code: `PUB-${suffix}` }
                    });
                    const addInstitute = (code: string) =>
                        withAuditTransaction(db, context, async (tx) => {
                            const cls = await tx.class.create({
                                data: {
                                    code,
                                    studyPeriodId: period.id,
                                    courseId: course.id
                                }
                            });
                            await tx.classSchedule.create({
                                data: {
                                    classId: cls.id,
                                    roomId: room.id,
                                    dayOfWeek: "MONDAY",
                                    start: "08:00",
                                    end: "10:00"
                                }
                            });
                        });
                    await addInstitute("IC");
                    const before = await head();
                    await reconcileDataPublicationBatches(db);
                    assert.equal(
                        await db.dataResourcePublicationHead.count({
                            where: {
                                scopeId: period.id,
                                resource: { in: ["classes", "class-schedules"] }
                            }
                        }),
                        0
                    );
                    await assert.rejects(
                        publishDataRevision(db, "courses", 0),
                        /active batch/
                    );
                    await db.jobRequest.update({
                        where: { id: first.id },
                        data: { status: "SUCCEEDED" }
                    });
                    await reconcileDataPublicationBatches(db);
                    assert.equal((await head()).revision, before.revision);
                    await withAuditTransaction(db, context, (tx) =>
                        tx.course.update({
                            where: { id: course.id },
                            data: { name: "Partial failed partition" }
                        })
                    );
                    await addInstitute("IMECC");
                    await db.jobRequest.update({
                        where: { id: second.id },
                        data: { status: "FAILED" }
                    });
                    await reconcileDataPublicationBatches(db);
                    assert.equal((await head()).revision, before.revision + 1n);
                    assert.equal(
                        (await verifyDataRevision(db, "classes", period.id))
                            .result,
                        "MATCH"
                    );
                    assert.equal(
                        (
                            await verifyDataRevision(
                                db,
                                "class-schedules",
                                period.id
                            )
                        ).result,
                        "MATCH"
                    );
                    assert.equal(
                        await db.classSchedule.count({
                            where: { class: { studyPeriodId: period.id } }
                        }),
                        2
                    );
                    assert.ok(
                        (
                            await db.dataPublicationBatch.findUniqueOrThrow({
                                where: { id: batch.id }
                            })
                        ).publicationCompletedAt
                    );
                    await reconcileDataPublicationBatches(db);
                    assert.equal((await head()).revision, before.revision + 1n);
                }
            );
            await t.test(
                "overlapping batches defer shared scopes and protect immutable publication history",
                async () => {
                    const a = await ensureDataPublicationBatch(db);
                    const b = await ensureDataPublicationBatch(db);
                    for (const batch of [a, b])
                        await withAuditTransaction(
                            db,
                            {
                                source: "injection",
                                runId: randomUUID(),
                                injectionName: "overlap",
                                mode: "inject",
                                publicationBatchId: batch.id
                            },
                            (tx) =>
                                tx.course.update({
                                    where: { id: course.id },
                                    data: { name: batch.id }
                                })
                        );
                    const before = await head();
                    await db.dataPublicationBatch.update({
                        where: { id: a.id },
                        data: { finishedAt: new Date() }
                    });
                    await reconcileDataPublicationBatches(db);
                    assert.equal((await head()).revision, before.revision);
                    await db.dataPublicationBatch.update({
                        where: { id: b.id },
                        data: { finishedAt: new Date() }
                    });
                    await reconcileDataPublicationBatches(db);
                    const after = await head();
                    assert.equal(after.revision, before.revision + 1n);
                    await assert.rejects(
                        db.dataResourcePublication.updateMany({
                            where: {
                                datasetEpoch: after.datasetEpoch,
                                resource: "courses",
                                scopeId: 0
                            },
                            data: { contentHash: "a".repeat(64) }
                        }),
                        /immutable/
                    );
                    await assert.rejects(
                        db.$executeRawUnsafe(
                            'TRUNCATE app."DataResourcePublication"'
                        ),
                        /immutable/
                    );
                    await assert.rejects(
                        db.dataResourcePublicationHead.update({
                            where: {
                                resource_scopeId: {
                                    resource: "courses",
                                    scopeId: 0
                                }
                            },
                            data: { contentHash: "b".repeat(64) }
                        }),
                        /matching immutable/
                    );
                }
            );
            await t.test(
                "one failed scope does not starve other scopes and retries without reloading an injection",
                async () => {
                    const batch = await ensureDataPublicationBatch(db);
                    const cls = await db.class.findFirstOrThrow({
                        where: { courseId: course.id }
                    });
                    await withAuditTransaction(
                        db,
                        {
                            source: "injection",
                            runId: randomUUID(),
                            injectionName: "isolated-failure",
                            mode: "inject",
                            publicationBatchId: batch.id
                        },
                        async (tx) => {
                            await tx.course.update({
                                where: { id: course.id },
                                data: { name: "Scope failure retry" }
                            });
                            await tx.class.update({
                                where: { id: cls.id },
                                data: { code: "Updated" }
                            });
                        }
                    );
                    await db.dataPublicationBatch.update({
                        where: { id: batch.id },
                        data: { finishedAt: new Date() }
                    });
                    let failOnce = true;
                    const intercepted = new Proxy(db, {
                        get(target, property) {
                            if (property !== "$transaction")
                                return Reflect.get(target, property);
                            return (
                                callback: Parameters<typeof db.$transaction>[0],
                                options?: { isolationLevel?: string }
                            ) => {
                                if (!options && failOnce) {
                                    failOnce = false;
                                    throw new Error("Simulated scope failure");
                                }
                                return db.$transaction(
                                    callback as never,
                                    options as never
                                );
                            };
                        }
                    });
                    const result =
                        await reconcileDataPublicationBatches(intercepted);
                    assert.equal(result.failedScopes.length, 1);
                    assert.ok(result.hashedScopes > 0);
                    assert.equal(
                        (
                            await db.dataPublicationBatch.findUniqueOrThrow({
                                where: { id: batch.id }
                            })
                        ).publicationCompletedAt,
                        null
                    );
                    await reconcileDataPublicationBatches(db);
                    assert.ok(
                        (
                            await db.dataPublicationBatch.findUniqueOrThrow({
                                where: { id: batch.id }
                            })
                        ).publicationCompletedAt
                    );
                    assert.equal(
                        (
                            await verifyDataRevision(
                                db,
                                "classes",
                                cls.studyPeriodId
                            )
                        ).result,
                        "MATCH"
                    );
                }
            );
            await t.test(
                "interrupted direct batches survive restart and require explicit recovery",
                async () => {
                    const batch = await ensureDataPublicationBatch(db);
                    await withAuditTransaction(
                        db,
                        {
                            source: "injection",
                            runId: randomUUID(),
                            injectionName: "direct",
                            mode: "inject",
                            publicationBatchId: batch.id
                        },
                        (tx) =>
                            tx.course.update({
                                where: { id: course.id },
                                data: { name: "Interrupted" }
                            })
                    );
                    await reconcileDataPublicationBatches(db);
                    await assert.rejects(
                        publishDataRevision(db, "courses", 0),
                        /active batch/
                    );
                    await recoverDataPublicationBatch(db, batch.id);
                    assert.equal(
                        (await verifyDataRevision(db, "courses", 0)).result,
                        "MATCH"
                    );
                }
            );
            await t.test(
                "missed capture is divergent against publication without creating a baseline",
                async () => {
                    await db.$transaction(async (tx) => {
                        await tx.$executeRawUnsafe(
                            'ALTER TABLE data."Course" DISABLE TRIGGER "captureResourceRevision"'
                        );
                        await tx.course.update({
                            where: { id: course.id },
                            data: { name: "Omitted" }
                        });
                        await tx.$executeRawUnsafe(
                            'ALTER TABLE data."Course" ENABLE TRIGGER "captureResourceRevision"'
                        );
                    });
                    assert.equal(
                        (await verifyDataRevision(db, "courses", 0)).result,
                        "DIVERGENCE"
                    );
                    await publishDataRevision(db, "courses", 0);
                    assert.equal(
                        (await verifyDataRevision(db, "courses", 0)).result,
                        "MATCH"
                    );
                }
            );
        } finally {
            await db.$disconnect();
        }
    }
);
