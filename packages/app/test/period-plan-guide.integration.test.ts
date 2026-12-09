import IO, {
    createBody,
    patchBody
} from "#/modules/planning/period-plan/PeriodPlan.contract.js";
import { createPeriodPlanService } from "#/modules/planning/period-plan/PeriodPlan.service.js";
import { createDatabaseClient } from "@pomi/db";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.POMI_APP_TEST_DATABASE_URL;
test(
    "period guides persist independent configurations and empty modes in PostgreSQL",
    { skip: !databaseUrl, timeout: 60000 },
    async () => {
        const url = new URL(databaseUrl!);
        assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
        assert.ok(url.pathname.endsWith("_test"));
        assert.notEqual(url.port, "5433");
        const prisma = createDatabaseClient(databaseUrl!);
        const rollback = new Error("rollback fixture");
        try {
            await assert.rejects(
                prisma.$transaction(
                    async (tx) => {
                        const token = randomUUID();
                        const user = await tx.user.create({
                            data: { principal: { create: { kind: "HUMAN" } } }
                        });
                        const other = await tx.user.create({
                            data: { principal: { create: { kind: "HUMAN" } } }
                        });
                        const unit = await tx.unit.create({
                            data: { code: token, name: "Guide test" }
                        });
                        const program = await tx.program.create({
                            data: {
                                code: randomInt(100000000, 200000000),
                                name: token,
                                unitId: unit.id
                            }
                        });
                        const catalog = await tx.catalog.create({
                            data: { year: randomInt(100000000, 200000000) }
                        });
                        const catalogProgram = await tx.catalogProgram.create({
                            data: {
                                programId: program.id,
                                catalogId: catalog.id
                            }
                        });
                        const variant = await tx.catalogProgramVariant.create({
                            data: { catalogProgramId: catalogProgram.id }
                        });
                        const suggestion = await tx.curriculumSuggestion.create(
                            { data: { catalogProgramVariantId: variant.id } }
                        );
                        const curriculum = await tx.curriculum.create({
                            data: { userId: user.id }
                        });
                        const foreign = await tx.curriculum.create({
                            data: { userId: other.id }
                        });
                        const period = await tx.studyPeriod.create({
                            data: {
                                year: randomInt(100000000, 200000000),
                                yearPeriod: "FIRST_SEMESTER",
                                startDate: new Date()
                            }
                        });
                        const course = await tx.course.create({
                            data: {
                                code: token,
                                name: "Guide course",
                                credits: 4
                            }
                        });
                        const classItem = await tx.class.create({
                            data: {
                                code: "A",
                                studyPeriodId: period.id,
                                courseId: course.id
                            }
                        });
                        const service = createPeriodPlanService({
                            prisma: tx as never
                        });
                        const created = await service.create(
                            user.id,
                            createBody.parse({
                                studyPeriodId: period.id,
                                classes: [classItem.id],
                                guide: { mode: "PROGRAM" }
                            })
                        );
                        assert.ok(created.isOk());
                        const id = created.value.id;
                        IO.schema.parse(created.value);
                        assert.equal(
                            "customCurriculumId" in created.value,
                            false
                        );
                        assert.equal("curriculumId" in created.value, false);
                        assert.equal(created.value.guide.program, null);
                        const config = {
                            catalogProgramId: catalogProgram.id,
                            catalogProgramVariantId: variant.id,
                            languageId: null,
                            suggestionId: suggestion.id
                        };
                        const updated = await service.patch(
                            user.id,
                            id,
                            patchBody.parse({
                                guide: {
                                    customCurriculumId: curriculum.id,
                                    program: config,
                                    manualCourseIds: [course.id]
                                }
                            })
                        );
                        assert.ok(updated.isOk());
                        IO.schema.parse(updated.value);
                        assert.deepEqual(updated.value.guide, {
                            mode: "PROGRAM",
                            customCurriculumId: curriculum.id,
                            program: config,
                            manualCourseIds: [course.id]
                        });
                        const manualBefore =
                            await tx.periodPlanningManualCourse.findMany({
                                where: { periodPlanningId: id }
                            });
                        const switched = await service.patch(user.id, id, {
                            guide: { mode: "CUSTOM_CURRICULUM" }
                        });
                        assert.ok(switched.isOk());
                        assert.deepEqual(switched.value.guide.program, config);
                        assert.deepEqual(
                            await tx.periodPlanningManualCourse.findMany({
                                where: { periodPlanningId: id }
                            }),
                            manualBefore
                        );
                        assert.equal(
                            switched.value.classes[0].id,
                            classItem.id
                        );
                        assert.equal(
                            (
                                await service.patch(user.id, id, {
                                    guide: { customCurriculumId: foreign.id }
                                })
                            ).isErr(),
                            true
                        );
                        const cleared = await service.patch(user.id, id, {
                            guide: { customCurriculumId: null, program: null }
                        });
                        assert.ok(cleared.isOk());
                        assert.equal(
                            cleared.value.guide.mode,
                            "CUSTOM_CURRICULUM"
                        );
                        assert.equal(
                            cleared.value.guide.customCurriculumId,
                            null
                        );
                        assert.equal(cleared.value.guide.program, null);
                        assert.deepEqual(cleared.value.guide.manualCourseIds, [
                            course.id
                        ]);
                        assert.equal(cleared.value.classes[0].id, classItem.id);
                        const empty = await service.patch(user.id, id, {
                            guide: { mode: "PROGRAM", manualCourseIds: [] }
                        });
                        assert.ok(empty.isOk());
                        assert.equal(empty.value.guide.program, null);
                        assert.deepEqual(empty.value.guide.manualCourseIds, []);
                        throw rollback;
                    },
                    { timeout: 30000 }
                ),
                (error) => error === rollback
            );
        } finally {
            await prisma.$disconnect();
        }
    }
);
