import { createCacheRevisionReader } from "#/cache/CacheRevisions.js";
import {
    createDatabaseClient,
    initializeDataPublications,
    installDataRevisions
} from "@pomi/db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const url = process.env.POMI_REVISIONS_TEST_DATABASE_URL;
test(
    "cache markers see committed relation changes before publication and ignore rollbacks",
    { skip: !url },
    async (t) => {
        assert.ok(
            new URL(url!).pathname.endsWith("_test"),
            "Cache integration requires a disposable _test database"
        );
        const db = createDatabaseClient(url!, { max: 4 });
        const cleanup: { run?: () => Promise<void> } = {};
        t.after(async () => {
            try {
                await cleanup.run?.();
            } finally {
                await db.$disconnect();
            }
        });
        await installDataRevisions(db);
        await initializeDataPublications(db);
        const suffix = randomUUID().slice(0, 8);
        const ids = await db.$transaction(async (tx) => {
            const unit = await tx.unit.create({
                data: { code: `CACHE-${suffix}`, name: "Cache fixture" }
            });
            const course = await tx.course.create({
                data: {
                    code: `C${suffix}`,
                    name: "Before",
                    credits: 4,
                    unitId: unit.id
                }
            });
            const catalog = await tx.catalog.create({
                data: { year: 5000 + Math.floor(Math.random() * 100000000) }
            });
            const annual = await tx.catalogCourse.create({
                data: {
                    catalogId: catalog.id,
                    courseId: course.id,
                    name: "Annual"
                }
            });
            const program = await tx.program.create({
                data: {
                    code: Math.floor(Math.random() * 100000000),
                    name: "Program",
                    unitId: unit.id
                }
            });
            const catalogProgram = await tx.catalogProgram.create({
                data: { catalogId: catalog.id, programId: program.id }
            });
            const block = await tx.courseBlock.create({
                data: { type: "mandatory", catalogProgramId: catalogProgram.id }
            });
            const requirement = await tx.courseRequirement.create({
                data: {
                    type: "specific",
                    courseId: course.id,
                    courseBlockId: block.id
                }
            });
            return {
                unit,
                course,
                catalog,
                annual,
                program,
                catalogProgram,
                block,
                requirement
            };
        });
        cleanup.run = async () => {
            await db.$transaction(async (tx) => {
                await tx.courseRequirement.delete({
                    where: { id: ids.requirement.id }
                });
                await tx.courseBlock.delete({ where: { id: ids.block.id } });
                await tx.catalogProgram.delete({
                    where: { id: ids.catalogProgram.id }
                });
                await tx.catalogCourse.delete({ where: { id: ids.annual.id } });
                await tx.catalog.delete({ where: { id: ids.catalog.id } });
                await tx.program.delete({ where: { id: ids.program.id } });
                await tx.course.delete({ where: { id: ids.course.id } });
                await tx.unit.delete({ where: { id: ids.unit.id } });
            });
        };
        const read = createCacheRevisionReader(db);
        const published =
            await db.dataResourcePublicationHead.findUniqueOrThrow({
                where: { resource_scopeId: { resource: "courses", scopeId: 0 } }
            });
        const before = await read(true);
        await db.course.update({
            where: { id: ids.course.id },
            data: { name: "Unpublished change" }
        });
        const after = await read(true);
        for (const resource of [
            "courses",
            "catalog-courses",
            "catalog-programs"
        ] as const)
            assert.notEqual(after.tokens[resource], before.tokens[resource]);
        assert.deepEqual(
            await db.dataResourcePublicationHead.findUniqueOrThrow({
                where: { resource_scopeId: { resource: "courses", scopeId: 0 } }
            }),
            published
        );
        await assert.rejects(
            db.$transaction(async (tx) => {
                await tx.course.update({
                    where: { id: ids.course.id },
                    data: { name: "Rolled back" }
                });
                throw new Error("rollback");
            }),
            /rollback/
        );
        assert.deepEqual(await read(true), after);
    }
);
