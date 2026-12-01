import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createDatabaseClient } from "../src/PrismaClient.js";
import {
    initializeDataPublications,
    publishDataRevision
} from "../src/dataPublications.js";
import { verifyDataRevision } from "../src/dataRevisionHash.js";
import { installDataRevisions } from "../src/dataRevisions.js";
import { inspectIdentityCleanup } from "../src/identityCleanup.js";

const url = process.env.POMI_REVISIONS_TEST_DATABASE_URL;
test(
    "transactional scoped revisions and administrative hashes",
    { skip: !url },
    async (t) => {
        const db = createDatabaseClient(url!, { max: 8 });
        try {
            await installDataRevisions(db);
            const suffix = randomUUID().slice(0, 8);
            const unit = await db.unit.create({
                data: { code: `REV-${suffix}`, name: "Revision fixture" }
            });
            const course = await db.course.create({
                data: {
                    code: `R${suffix}`,
                    name: "Original",
                    credits: 6,
                    unitId: unit.id
                }
            });
            const program = await db.program.create({
                data: {
                    code: Math.floor(Math.random() * 100000000),
                    name: "Program",
                    unitId: unit.id
                }
            });
            const catalog = await db.catalog.create({
                data: { year: 4000 + Math.floor(Math.random() * 100000000) }
            });
            const other = await db.catalog.create({
                data: { year: catalog.year + 1 }
            });
            const annual = await db.catalogCourse.create({
                data: {
                    catalogId: catalog.id,
                    courseId: course.id,
                    name: "Annual"
                }
            });
            const cp = await db.catalogProgram.create({
                data: { catalogId: catalog.id, programId: program.id }
            });
            const variant = await db.catalogProgramVariant.create({
                data: { catalogProgramId: cp.id, programId: program.id }
            });
            const block = await db.courseBlock.create({
                data: { type: "mandatory", catalogProgramVariantId: variant.id }
            });
            const requirement = await db.courseRequirement.create({
                data: {
                    courseBlockId: block.id,
                    type: "specific",
                    courseId: course.id
                }
            });
            const group = await db.catalogCoursePrerequisiteGroup.create({
                data: { catalogCourseId: annual.id }
            });
            const period = await db.studyPeriod.create({
                data: {
                    year: catalog.year,
                    yearPeriod: "FIRST_SEMESTER",
                    startDate: new Date("2027-01-01")
                }
            });
            const room = await db.room.create({
                data: { code: `REV-${suffix}` }
            });
            const cls = await db.class.create({
                data: {
                    code: "A",
                    courseId: course.id,
                    studyPeriodId: period.id
                }
            });
            const schedule = await db.classSchedule.create({
                data: {
                    classId: cls.id,
                    roomId: room.id,
                    dayOfWeek: "MONDAY",
                    start: "08:00",
                    end: "10:00"
                }
            });
            const revision = async (resource: string, scopeId: number) =>
                (
                    await db.dataResourceRevision.findUniqueOrThrow({
                        where: { resource_scopeId: { resource, scopeId } }
                    })
                ).revision;
            await t.test(
                "global courses and scoped classes cover relations and cascades",
                async () => {
                    const otherPeriod = await db.studyPeriod.create({
                        data: {
                            year: catalog.year + 1,
                            yearPeriod: "FIRST_SEMESTER",
                            startDate: new Date("2028-01-01")
                        }
                    });
                    const otherClass = await db.class.create({
                        data: {
                            code: "B",
                            courseId: course.id,
                            studyPeriodId: otherPeriod.id
                        }
                    });
                    const professor = await db.professor.create({
                        data: { name: `Professor ${suffix}` }
                    });
                    let before = await revision("classes", period.id);
                    let untouched = await revision("classes", otherPeriod.id);
                    await db.class.update({
                        where: { id: cls.id },
                        data: { professors: { connect: { id: professor.id } } }
                    });
                    assert.ok((await revision("classes", period.id)) > before);
                    assert.equal(
                        await revision("classes", otherPeriod.id),
                        untouched
                    );
                    before = await revision("classes", period.id);
                    const baseline = await verifyDataRevision(
                        db,
                        "classes",
                        period.id
                    );
                    await db.professor.update({
                        where: { id: professor.id },
                        data: { name: `Renamed ${suffix}` }
                    });
                    assert.ok((await revision("classes", period.id)) > before);
                    assert.notEqual(
                        (await verifyDataRevision(db, "classes", period.id))
                            .contentHash,
                        baseline.contentHash
                    );
                    before = await revision("classes", period.id);
                    await db.professor.delete({ where: { id: professor.id } });
                    assert.ok((await revision("classes", period.id)) > before);
                    await db.classReservation.create({
                        data: { classId: cls.id, programId: program.id }
                    });
                    before = await revision("classes", period.id);
                    await db.program.update({
                        where: { id: program.id },
                        data: { name: "Reserved program renamed" }
                    });
                    assert.ok((await revision("classes", period.id)) > before);
                    before = await revision("classes", period.id);
                    untouched = await revision("classes", otherPeriod.id);
                    await db.classReservation.update({
                        where: {
                            classId_programId: {
                                classId: cls.id,
                                programId: program.id
                            }
                        },
                        data: { classId: otherClass.id }
                    });
                    assert.ok((await revision("classes", period.id)) > before);
                    assert.ok(
                        (await revision("classes", otherPeriod.id)) > untouched
                    );
                    const containment = await db.courseContainment.create({
                        data: { courseId: course.id }
                    });
                    const containmentGroup =
                        await db.courseContainmentGroup.create({
                            data: { containmentId: containment.id }
                        });
                    let coursesBefore = await revision("courses", 0);
                    await db.courseContainmentMember.create({
                        data: {
                            groupId: containmentGroup.id,
                            courseId: course.id,
                            prerequisiteOnly: true
                        }
                    });
                    assert.ok((await revision("courses", 0)) > coursesBefore);
                    const courseBaseline = await verifyDataRevision(
                        db,
                        "courses",
                        0
                    );
                    coursesBefore = await revision("courses", 0);
                    await db.courseContainment.delete({
                        where: { id: containment.id }
                    });
                    assert.ok((await revision("courses", 0)) > coursesBefore);
                    assert.notEqual(
                        (await verifyDataRevision(db, "courses", 0))
                            .contentHash,
                        courseBaseline.contentHash
                    );
                    before = await revision("classes", period.id);
                    untouched = await revision("classes", otherPeriod.id);
                    await db.class.update({
                        where: { id: cls.id },
                        data: { studyPeriodId: otherPeriod.id }
                    });
                    assert.ok((await revision("classes", period.id)) > before);
                    assert.ok(
                        (await revision("classes", otherPeriod.id)) > untouched
                    );
                    await db.class.update({
                        where: { id: cls.id },
                        data: { studyPeriodId: period.id }
                    });
                    before = await revision("classes", otherPeriod.id);
                    await db.class.delete({ where: { id: otherClass.id } });
                    assert.ok(
                        (await revision("classes", otherPeriod.id)) > before
                    );
                    await db.studyPeriod.delete({
                        where: { id: otherPeriod.id }
                    });
                    const stableGlobal = await revision("courses", 0);
                    const stableClasses = await revision("classes", period.id);
                    await installDataRevisions(db);
                    assert.equal(await revision("courses", 0), stableGlobal);
                    assert.equal(
                        await revision("classes", period.id),
                        stableClasses
                    );
                }
            );
            await t.test(
                "course filters, unit fields and period fields invalidate their dependencies",
                async () => {
                    const category = await db.category.create({
                        data: { name: `Revision ${suffix}` }
                    });
                    const tag = await db.tag.create({
                        data: { name: "Filter", categoryId: category.id }
                    });
                    let before = await revision("courses", 0);
                    const baseline = await verifyDataRevision(db, "courses", 0);
                    await db.courseTag.create({
                        data: { courseId: course.id, tagId: tag.id }
                    });
                    assert.ok((await revision("courses", 0)) > before);
                    assert.notEqual(
                        (await verifyDataRevision(db, "courses", 0))
                            .contentHash,
                        baseline.contentHash
                    );
                    before = await revision("courses", 0);
                    await db.courseTag.delete({
                        where: {
                            courseId_tagId: {
                                courseId: course.id,
                                tagId: tag.id
                            }
                        }
                    });
                    assert.ok((await revision("courses", 0)) > before);
                    await db.tag.delete({ where: { id: tag.id } });
                    await db.category.delete({ where: { id: category.id } });
                    before = await revision("courses", 0);
                    let classBefore = await revision("classes", period.id);
                    await db.unit.update({
                        where: { id: unit.id },
                        data: { code: `RENAMED-${suffix}` }
                    });
                    assert.ok((await revision("courses", 0)) > before);
                    assert.ok(
                        (await revision("classes", period.id)) > classBefore
                    );
                    classBefore = await revision("classes", period.id);
                    await db.studyPeriod.update({
                        where: { id: period.id },
                        data: { startDate: new Date("2027-02-01") }
                    });
                    assert.ok(
                        (await revision("classes", period.id)) > classBefore
                    );
                    before = await revision("courses", 0);
                    const detached = await db.course.create({
                        data: {
                            code: `UNBOUND-${suffix}`,
                            name: "Unbound",
                            credits: 1
                        }
                    });
                    assert.ok((await revision("courses", 0)) > before);
                    before = await revision("courses", 0);
                    await db.course.delete({ where: { id: detached.id } });
                    assert.ok((await revision("courses", 0)) > before);
                }
            );
            await t.test(
                "shared fields update all dependent resources and preserve other catalogs",
                async () => {
                    const before = await revision(
                        "catalog-programs",
                        catalog.id
                    );
                    const beforeCourse = await revision(
                        "catalog-courses",
                        catalog.id
                    );
                    const beforeSchedule = await revision(
                        "class-schedules",
                        period.id
                    );
                    const untouched = await revision(
                        "catalog-programs",
                        other.id
                    );
                    await db.course.update({
                        where: { id: course.id },
                        data: { name: "Changed" }
                    });
                    assert.ok(
                        (await revision("catalog-programs", catalog.id)) >
                            before
                    );
                    assert.ok(
                        (await revision("catalog-courses", catalog.id)) >
                            beforeCourse
                    );
                    assert.ok(
                        (await revision("class-schedules", period.id)) >
                            beforeSchedule
                    );
                    assert.equal(
                        await revision("catalog-programs", other.id),
                        untouched
                    );
                }
            );
            await t.test("no-op and rollback preserve revisions", async () => {
                const globalBefore = await revision("courses", 0);
                const classesBefore = await revision("classes", period.id);
                const before = await revision("catalog-programs", catalog.id);
                await db.$executeRaw`UPDATE data."Course" SET name=name WHERE id=${course.id}`;
                assert.equal(
                    await revision("catalog-programs", catalog.id),
                    before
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
                    await revision("catalog-programs", catalog.id),
                    before
                );
                assert.equal(await revision("courses", 0), globalBefore);
                assert.equal(
                    await revision("classes", period.id),
                    classesBefore
                );
            });
            await t.test(
                "concurrent commits do not lose invalidations",
                async () => {
                    const before = await revision(
                        "catalog-programs",
                        catalog.id
                    );
                    const globalBefore = await revision("courses", 0);
                    const classesBefore = await revision("classes", period.id);
                    await Promise.all(
                        Array.from(
                            { length: 8 },
                            (_, i) =>
                                db.$executeRaw`UPDATE data."Course" SET name=${`Concurrent ${i}`} WHERE id=${course.id}`
                        )
                    );
                    assert.equal(
                        await revision("catalog-programs", catalog.id),
                        before + 8n
                    );
                    assert.equal(
                        await revision("courses", 0),
                        globalBefore + 8n
                    );
                    assert.equal(
                        await revision("classes", period.id),
                        classesBefore + 8n
                    );
                }
            );
            await t.test(
                "prerequisite relations and cascade deletion invalidate annual courses",
                async () => {
                    let before = await revision("catalog-courses", catalog.id);
                    await db.catalogCoursePrerequisiteItem.create({
                        data: {
                            groupId: group.id,
                            courseId: course.id,
                            fulfillment: "FULL"
                        }
                    });
                    assert.ok(
                        (await revision("catalog-courses", catalog.id)) > before
                    );
                    before = await revision("catalog-courses", catalog.id);
                    await db.catalogCoursePrerequisiteGroup.delete({
                        where: { id: group.id }
                    });
                    assert.ok(
                        (await revision("catalog-courses", catalog.id)) > before
                    );
                }
            );
            await t.test("room updates invalidate schedules", async () => {
                const before = await revision("class-schedules", period.id);
                await db.room.update({
                    where: { id: room.id },
                    data: { code: `UPDATED-${suffix}` }
                });
                assert.ok(
                    (await revision("class-schedules", period.id)) > before
                );
            });
            await t.test(
                "hashes have a baseline and stable matches for all five resources",
                async () => {
                    for (const [resource, id] of [
                        ["catalog-courses", catalog.id],
                        ["catalog-programs", catalog.id],
                        ["class-schedules", period.id],
                        ["classes", period.id],
                        ["courses", 0]
                    ] as const) {
                        await initializeDataPublications(db);
                        await publishDataRevision(db, resource, id);
                        const baseline = await verifyDataRevision(
                            db,
                            resource,
                            id
                        );
                        const match = await verifyDataRevision(
                            db,
                            resource,
                            id
                        );
                        assert.equal(baseline.result, "MATCH");
                        assert.equal(match.result, "MATCH");
                        assert.equal(match.contentHash, baseline.contentHash);
                    }
                }
            );
            await t.test(
                "administrative hashes detect missed course and class writes",
                async () => {
                    for (const [resource, scopeId, table, id] of [
                        ["courses", 0, "Course", course.id],
                        ["classes", period.id, "Class", cls.id]
                    ] as const) {
                        await publishDataRevision(db, resource, scopeId);
                        const baseline = await verifyDataRevision(
                            db,
                            resource,
                            scopeId
                        );
                        await db.$transaction(async (tx) => {
                            await tx.$executeRawUnsafe(
                                `ALTER TABLE data."${table}" DISABLE TRIGGER "captureResourceRevision"`
                            );
                            await tx.$executeRawUnsafe(
                                `UPDATE data."${table}" SET code=code || '-omitted' WHERE id=$1`,
                                id
                            );
                            await tx.$executeRawUnsafe(
                                `ALTER TABLE data."${table}" ENABLE TRIGGER "captureResourceRevision"`
                            );
                        });
                        const divergence = await verifyDataRevision(
                            db,
                            resource,
                            scopeId
                        );
                        assert.equal(divergence.result, "DIVERGENCE");
                        assert.equal(
                            divergence.observedRevision,
                            baseline.observedRevision
                        );
                        await db.$executeRawUnsafe(
                            `UPDATE data."${table}" SET code=replace(code,'-omitted','') WHERE id=$1`,
                            id
                        );
                    }
                }
            );
            await t.test(
                "omitted capture is detected without replacing the original baseline",
                async () => {
                    await publishDataRevision(
                        db,
                        "catalog-programs",
                        catalog.id
                    );
                    const baseline = await verifyDataRevision(
                        db,
                        "catalog-programs",
                        catalog.id
                    );
                    await db.$transaction(async (tx) => {
                        await tx.$executeRawUnsafe(
                            'ALTER TABLE data."Course" DISABLE TRIGGER "captureResourceRevision"'
                        );
                        await tx.course.update({
                            where: { id: course.id },
                            data: { name: "Deliberate omission" }
                        });
                        await tx.$executeRawUnsafe(
                            'ALTER TABLE data."Course" ENABLE TRIGGER "captureResourceRevision"'
                        );
                    });
                    const divergence = await verifyDataRevision(
                        db,
                        "catalog-programs",
                        catalog.id
                    );
                    assert.equal(
                        divergence.observedRevision,
                        baseline.observedRevision
                    );
                    assert.equal(divergence.result, "DIVERGENCE");
                    await db.dataResourceVerification.update({
                        where: { id: divergence.id },
                        data: { verifiedAt: new Date(0) }
                    });
                    assert.equal(
                        (
                            await verifyDataRevision(
                                db,
                                "catalog-programs",
                                catalog.id
                            )
                        ).result,
                        "DIVERGENCE"
                    );
                }
            );
            await t.test(
                "a shared dependency update sees a concurrently committed new relation",
                async () => {
                    const detached = await db.course.create({
                        data: {
                            code: `D${suffix}`,
                            name: "Detached",
                            credits: 2
                        }
                    });
                    const before = await revision(
                        "catalog-programs",
                        catalog.id
                    );
                    let inserted!: () => void;
                    let release!: () => void;
                    const ready = new Promise<void>((yes) => {
                        inserted = yes;
                    });
                    const gate = new Promise<void>((yes) => {
                        release = yes;
                    });
                    const writer = db.$transaction(
                        async (tx) => {
                            const relation = await tx.courseRequirement.create({
                                data: {
                                    courseBlockId: block.id,
                                    type: "specific",
                                    courseId: detached.id
                                }
                            });
                            inserted();
                            await gate;
                            return relation;
                        },
                        { timeout: 10000 }
                    );
                    await ready;
                    const update = db.course.update({
                        where: { id: detached.id },
                        data: { name: "Concurrent name" }
                    });
                    const pending = Promise.resolve(update);
                    let waiting = false;
                    for (let i = 0; i < 100; i++) {
                        const [locks] = await db.$queryRaw<
                            Array<{ waiting: boolean }>
                        >`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted) AS waiting`;
                        if (locks.waiting) {
                            waiting = true;
                            break;
                        }
                        await new Promise((yes) => setTimeout(yes, 10));
                    }
                    release();
                    const relation = await writer;
                    await pending;
                    assert.equal(waiting, true);
                    assert.equal(
                        await revision("catalog-programs", catalog.id),
                        before + 2n
                    );
                    await db.courseRequirement.delete({
                        where: { id: relation.id }
                    });
                    await db.course.delete({ where: { id: detached.id } });
                }
            );
            await t.test(
                "moving a program updates old and new catalogs",
                async () => {
                    const previous = await revision(
                        "catalog-programs",
                        catalog.id
                    );
                    const next = await revision("catalog-programs", other.id);
                    await db.catalogProgram.update({
                        where: { id: cp.id },
                        data: { catalogId: other.id }
                    });
                    assert.ok(
                        (await revision("catalog-programs", catalog.id)) >
                            previous
                    );
                    assert.ok(
                        (await revision("catalog-programs", other.id)) > next
                    );
                }
            );
            await t.test(
                "snapshot-isolated writers are rejected instead of missing dependencies",
                async () => {
                    await assert.rejects(
                        db.$transaction(
                            async (tx) => {
                                await tx.course.update({
                                    where: { id: course.id },
                                    data: { name: "Unsupported snapshot" }
                                });
                            },
                            { isolationLevel: "RepeatableRead" }
                        ),
                        /READ COMMITTED/
                    );
                }
            );
            await t.test(
                "deployment identity audit excludes only declared revision metadata",
                async () => {
                    const excluded = [
                        "DataRevisionState",
                        "DataResourceRevision",
                        "DataResourceVerification"
                    ];
                    const before = await inspectIdentityCleanup(db, excluded);
                    await db.dataResourceRevision.update({
                        where: {
                            resource_scopeId: {
                                resource: "catalog-programs",
                                scopeId: catalog.id
                            }
                        },
                        data: { revision: { increment: 1 } }
                    });
                    const after = await inspectIdentityCleanup(db, excluded);
                    assert.equal(before.digest, after.digest);
                    assert.equal("DataResourceRevision" in after.counts, false);
                    assert.equal("User" in after.counts, true);
                    assert.equal(
                        "DataResourceRevision" in
                            (await inspectIdentityCleanup(db)).counts,
                        true
                    );
                }
            );
            await t.test(
                "a failed later batch transaction preserves earlier committed data and revision",
                async () => {
                    const before = await revision(
                        "catalog-courses",
                        catalog.id
                    );
                    await db.course.update({
                        where: { id: course.id },
                        data: { credits: { increment: 1 } }
                    });
                    const committed = await revision(
                        "catalog-courses",
                        catalog.id
                    );
                    const globalCommitted = await revision("courses", 0);
                    const classesCommitted = await revision(
                        "classes",
                        period.id
                    );
                    const stored = await db.course.findUniqueOrThrow({
                        where: { id: course.id }
                    });
                    assert.ok(committed > before);
                    await assert.rejects(
                        db.$transaction(async (tx) => {
                            await tx.course.update({
                                where: { id: course.id },
                                data: { credits: { increment: 100 } }
                            });
                            throw new Error("later batch failed");
                        }),
                        /later batch failed/
                    );
                    assert.equal(
                        await revision("catalog-courses", catalog.id),
                        committed
                    );
                    assert.equal(await revision("courses", 0), globalCommitted);
                    assert.equal(
                        await revision("classes", period.id),
                        classesCommitted
                    );
                    assert.equal(
                        (
                            await db.course.findUniqueOrThrow({
                                where: { id: course.id }
                            })
                        ).credits,
                        stored.credits
                    );
                }
            );
            await t.test("truncate is explicitly rejected", async () => {
                await assert.rejects(
                    db.$executeRawUnsafe(
                        'TRUNCATE data."ClassSchedule" CASCADE'
                    ),
                    /TRUNCATE requires/
                );
            });
            await db.classSchedule.delete({ where: { id: schedule.id } });
            await db.class.delete({ where: { id: cls.id } });
            await db.studyPeriod.delete({ where: { id: period.id } });
            await db.room.delete({ where: { id: room.id } });
            await db.courseRequirement.delete({
                where: { id: requirement.id }
            });
            await db.catalogProgram.delete({ where: { id: cp.id } });
            await db.catalog.delete({ where: { id: catalog.id } });
            await db.catalog.delete({ where: { id: other.id } });
            await db.program.delete({ where: { id: program.id } });
            await db.course.delete({ where: { id: course.id } });
            await db.unit.delete({ where: { id: unit.id } });
        } finally {
            await db.$disconnect();
        }
    }
);
