import {
    createBody,
    patchBody
} from "#/modules/planning/period-plan/PeriodPlan.contract.js";
import { createPeriodPlanService } from "#/modules/planning/period-plan/PeriodPlan.service.js";
import { createDatabaseClient, type PrismaClient } from "@pomi/db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const url = process.env.ACADEMIC_TEST_DATABASE_URL;
test(
    "turma inativa permanece no planejamento salvo e bloqueia novas seleções",
    { skip: !url },
    async () => {
        const target = new URL(url!);
        assert.ok(
            ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)
        );
        assert.ok(target.pathname.endsWith("_test"));
        assert.notEqual(target.port, "5433");
        const prisma = createDatabaseClient(url!);
        const rollback = new Error("rollback inactive offering fixture");
        try {
            await assert.rejects(
                prisma.$transaction(
                    async (tx) => {
                        const user = await tx.user.create({
                            data: { principal: { create: { kind: "HUMAN" } } }
                        });
                        const course = await tx.course.create({
                            data: {
                                code: randomUUID(),
                                name: "Teste",
                                credits: 4
                            }
                        });
                        const period = await tx.studyPeriod.create({
                            data: {
                                year: 3000,
                                yearPeriod: "FIRST_SEMESTER",
                                startDate: new Date("3000-02-01Z")
                            }
                        });
                        const offering = await tx.class.create({
                            data: {
                                code: "A",
                                courseId: course.id,
                                studyPeriodId: period.id
                            }
                        });
                        const service = createPeriodPlanService({
                            prisma: tx as unknown as PrismaClient
                        });
                        const created = await service.create(
                            user.id,
                            createBody.parse({
                                name: "Plano",
                                studyPeriodId: period.id,
                                classes: [offering.id]
                            })
                        );
                        assert.equal(created.isOk(), true);
                        if (created.isErr())
                            throw new Error("Plano não criado");
                        await tx.class.update({
                            where: { id: offering.id },
                            data: { isActive: false }
                        });
                        const retained = await service.patch(
                            user.id,
                            created.value.id,
                            patchBody.parse({
                                name: "Plano atualizado",
                                classes: { set: [offering.id] }
                            })
                        );
                        assert.equal(retained.isOk(), true);
                        if (retained.isOk())
                            assert.equal(
                                retained.value.classes[0].isActive,
                                false
                            );
                        const rejected = await service.create(
                            user.id,
                            createBody.parse({
                                name: "Novo",
                                studyPeriodId: period.id,
                                classes: [offering.id]
                            })
                        );
                        assert.equal(rejected.isErr(), true);
                        const removed = await service.patch(
                            user.id,
                            created.value.id,
                            patchBody.parse({
                                classes: { remove: [offering.id] }
                            })
                        );
                        assert.equal(removed.isOk(), true);
                        if (removed.isOk())
                            assert.equal(removed.value.classes.length, 0);
                        throw rollback;
                    },
                    { timeout: 60000 }
                ),
                (error) => error === rollback
            );
        } finally {
            await prisma.$disconnect();
        }
    }
);
