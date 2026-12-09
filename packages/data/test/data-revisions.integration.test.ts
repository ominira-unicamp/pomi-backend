import { getDataRevisions } from "#/modules/data-revisions/DataRevisions.service.js";
import {
    createDatabaseClient,
    initializeDataPublications,
    installDataRevisions,
    publishDataRevision
} from "@pomi/db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const url = process.env.POMI_REVISIONS_TEST_DATABASE_URL;
test(
    "manifest stays published across partial commits and changes only after publication",
    { skip: !url },
    async () => {
        const db = createDatabaseClient(url!, { max: 4 });
        const suffix = randomUUID().slice(0, 8);
        let unitId: number | undefined;
        let courseId: number | undefined;
        try {
            await installDataRevisions(db);
            await initializeDataPublications(db);
            const unit = await db.unit.create({
                data: { code: `ACQ-${suffix}`, name: "Acquisition fixture" }
            });
            unitId = unit.id;
            const course = await db.course.create({
                data: {
                    code: `Q${suffix}`,
                    name: "Original",
                    credits: 4,
                    unitId
                }
            });
            courseId = course.id;
            await publishDataRevision(db, "courses", 0);
            const read = async () =>
                (await getDataRevisions(db, { resources: ["courses"] }))
                    .resources[0].scopes[0];
            const before = await read();
            assert.equal("generation" in before, false);
            assert.equal("publicationPending" in before, false);
            await db.course.update({
                where: { id: courseId },
                data: { name: "Intermediate" }
            });
            const during = await read();
            assert.deepEqual(during, before);
            assert.equal(
                (await db.course.findUniqueOrThrow({ where: { id: courseId } }))
                    .name,
                "Intermediate"
            );
            await db.course.update({
                where: { id: courseId },
                data: { name: "Published" }
            });
            assert.deepEqual(await read(), before);
            await publishDataRevision(db, "courses", 0);
            const after = await read();
            assert.equal(
                BigInt(after.revision!),
                BigInt(before.revision!) + 1n
            );
            assert.notEqual(after.contentHash, before.contentHash);
            await publishDataRevision(db, "courses", 0);
            assert.deepEqual(await read(), after);
            await assert.rejects(
                db.$transaction(async (tx) => {
                    await tx.course.update({
                        where: { id: courseId },
                        data: { name: "Rollback" }
                    });
                    throw new Error("rollback");
                })
            );
            assert.deepEqual(await read(), after);
        } finally {
            if (courseId !== undefined)
                await db.course.delete({ where: { id: courseId } });
            if (unitId !== undefined)
                await db.unit.delete({ where: { id: unitId } });
            await publishDataRevision(db, "courses", 0);
            await db.$disconnect();
        }
    }
);
