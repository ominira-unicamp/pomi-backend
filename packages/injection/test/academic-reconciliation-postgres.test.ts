import { createDatabaseClient } from "@pomi/db";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pino from "pino";
import { injectAcademicDataSnapshot } from "../src/services/AcademicDataSnapshotInjection.js";
import {
    loadAcademicPartition,
    rollbackAcademicPartition
} from "../src/services/AcademicReconciliation.js";
import type { InjectionContext } from "../src/services/InjectionTypes.js";
import { beginSnapshotPersistence } from "../src/snapshots.js";

const url = process.env.ACADEMIC_TEST_DATABASE_URL;
test(
    "reconciliação PostgreSQL: atomicidade, fonte da verdade, faltas, prévia, idempotência e rollback",
    { skip: !url },
    async () => {
        const target = new URL(url!);
        assert.ok(
            ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)
        );
        assert.ok(target.pathname.endsWith("_test"));
        assert.notEqual(target.port, "5433");
        const db = createDatabaseClient(url!);
        const directory = await mkdtemp(
            join(tmpdir(), "academic-reconciliation-")
        );
        const logger = Object.assign(pino({ level: "silent" }), {
            change() {}
        });
        const institute = `ZZ${randomUUID().replace(/-/g, "").slice(0, 7).toUpperCase()}`;
        const year = 2200 + Math.floor(Math.random() * 700);
        const code = `F${Math.floor(Math.random() * 1000)
            .toString()
            .padStart(3, "0")}`;
        let fixtureUserId: number | undefined;
        let fixturePrincipalId: number | undefined;
        let fixturePeriodId: number | undefined;
        let fixtureCourseId: number | undefined;
        let extraPeriodId: number | undefined;
        const extraCourseIds: number[] = [];
        const newProfessorName = `Docente Novo ${institute}`;
        const oldProfessorName = `Docente Anterior ${institute}`;
        const roomCode = `${institute}-1`;
        try {
            const user = await db.user.create({
                data: { principal: { create: { kind: "HUMAN" } } }
            });
            fixtureUserId = user.id;
            fixturePrincipalId = user.principalId;
            const period = await db.studyPeriod.create({
                data: {
                    year,
                    yearPeriod: "FIRST_SEMESTER",
                    startDate: new Date(`${year}-03-01T00:00:00Z`)
                }
            });
            fixturePeriodId = period.id;
            const unit = await db.unit.create({
                data: { code: institute, name: "Instituto Teste" }
            });
            const course = await db.course.create({
                data: {
                    code,
                    name: "Nome do catálogo",
                    credits: 6,
                    unitId: unit.id
                }
            });
            fixtureCourseId = course.id;
            const oldProfessor = await db.professor.create({
                data: { name: oldProfessorName }
            });
            const room = await db.room.create({ data: { code: roomCode } });
            const a = await db.class.create({
                data: {
                    code: "A",
                    courseId: course.id,
                    studyPeriodId: period.id,
                    professors: { connect: { id: oldProfessor.id } }
                }
            });
            const b = await db.class.create({
                data: {
                    code: "B",
                    courseId: course.id,
                    studyPeriodId: period.id
                }
            });
            const other = await db.class.create({
                data: {
                    code: "PG",
                    courseId: course.id,
                    studyPeriodId: period.id
                }
            });
            const vanishedCourse = await db.course.create({
                data: {
                    code: `${institute}G`,
                    name: "Disciplina ausente",
                    credits: 2,
                    unitId: unit.id
                }
            });
            extraCourseIds.push(vanishedCourse.id);
            const vanished = await db.class.create({
                data: {
                    code: "G",
                    courseId: vanishedCourse.id,
                    studyPeriodId: period.id
                }
            });
            const otherUnit = await db.unit.create({
                data: { code: `${institute}O`, name: "Outro instituto" }
            });
            const outsideCourse = await db.course.create({
                data: {
                    code: `${institute}O`,
                    name: "Outra disciplina",
                    credits: 2,
                    unitId: otherUnit.id
                }
            });
            extraCourseIds.push(outsideCourse.id);
            const outside = await db.class.create({
                data: {
                    code: "O",
                    courseId: outsideCourse.id,
                    studyPeriodId: period.id
                }
            });
            const otherPeriod = await db.studyPeriod.create({
                data: {
                    year,
                    yearPeriod: "SECOND_SEMESTER",
                    startDate: new Date(`${year}-08-01Z`)
                }
            });
            extraPeriodId = otherPeriod.id;
            const outsidePeriod = await db.class.create({
                data: {
                    code: "S",
                    courseId: course.id,
                    studyPeriodId: otherPeriod.id
                }
            });
            const planned = await db.class.create({
                data: {
                    code: "P",
                    courseId: course.id,
                    studyPeriodId: period.id
                }
            });
            await db.periodPlanning.create({
                data: {
                    userId: user.id,
                    studyPeriodId: period.id,
                    classes: { connect: { id: planned.id } }
                }
            });
            const evaluated = await db.class.create({
                data: {
                    code: "E",
                    courseId: course.id,
                    studyPeriodId: period.id
                }
            });
            await db.professorEvaluation.create({
                data: {
                    userId: user.id,
                    classId: evaluated.id,
                    professorId: oldProfessor.id,
                    wouldTakeAgain: 1,
                    fairness: 3,
                    clarity: 3,
                    difficulty: 3
                }
            });
            const attemptOnly = await db.class.create({
                data: {
                    code: "T",
                    courseId: course.id,
                    studyPeriodId: period.id
                }
            });
            await db.studentCourseAttempt.create({
                data: {
                    userId: user.id,
                    courseId: course.id,
                    studyPeriodId: null,
                    classId: attemptOnly.id,
                    status: "ENROLLED"
                }
            });
            const deletedSchedule = await db.classSchedule.create({
                data: {
                    classId: b.id,
                    roomId: room.id,
                    dayOfWeek: "FRIDAY",
                    start: "08:00",
                    end: "10:00"
                }
            });
            const schedule = await db.classSchedule.create({
                data: {
                    classId: a.id,
                    roomId: room.id,
                    dayOfWeek: "MONDAY",
                    start: "08:00",
                    end: "10:00"
                }
            });
            const unused = await db.classSchedule.create({
                data: {
                    classId: a.id,
                    roomId: room.id,
                    dayOfWeek: "TUESDAY",
                    start: "08:00",
                    end: "10:00"
                }
            });
            const attempt = await db.studentCourseAttempt.create({
                data: {
                    userId: user.id,
                    courseId: course.id,
                    studyPeriodId: period.id,
                    classId: a.id,
                    status: "ENROLLED"
                }
            });
            await db.studentAbsence.create({
                data: {
                    studentCourseAttemptId: attempt.id,
                    classScheduleId: schedule.id,
                    date: new Date("2091-03-05Z")
                }
            });
            const absenceOnly = await db.class.create({
                data: {
                    code: "F",
                    courseId: course.id,
                    studyPeriodId: period.id
                }
            });
            const absenceOnlySchedule = await db.classSchedule.create({
                data: {
                    classId: absenceOnly.id,
                    roomId: room.id,
                    dayOfWeek: "THURSDAY",
                    start: "08:00",
                    end: "10:00"
                }
            });
            await db.studentAbsence.create({
                data: {
                    studentCourseAttemptId: attempt.id,
                    classScheduleId: absenceOnlySchedule.id,
                    date: new Date(`${year}-03-06Z`)
                }
            });
            let context: InjectionContext;
            async function snapshot(
                reservations: number[] = [],
                empty = false
            ) {
                const snapshotId = randomUUID();
                const inputPath = join(directory, snapshotId);
                const { mkdir } = await import("node:fs/promises");
                await mkdir(inputPath);
                const data = {
                    year,
                    semester: 1,
                    institutes: [
                        {
                            code: institute,
                            name: "Instituto Teste",
                            courses: [
                                {
                                    code,
                                    name: "Nome da oferta",
                                    credits: 2,
                                    classes: [
                                        {
                                            name: "A",
                                            professors: [newProfessorName],
                                            classes: [
                                                {
                                                    weekday: "Quarta",
                                                    time: {
                                                        start: "10:00",
                                                        end: "12:00"
                                                    },
                                                    room: roomCode
                                                }
                                            ],
                                            reservations
                                        }
                                    ]
                                }
                            ],
                            coverage: {
                                discovered: [
                                    {
                                        code,
                                        url: "https://www.dac.unicamp.br/test"
                                    }
                                ],
                                collected: [code],
                                rejected: [],
                                emptyConfirmed: false
                            }
                        }
                    ]
                };
                if (empty) {
                    data.institutes[0].courses = [];
                    data.institutes[0].coverage = {
                        discovered: [],
                        collected: [],
                        rejected: [],
                        emptyConfirmed: true
                    };
                }
                const bytes = JSON.stringify({ data, issues: [], pages: [] });
                await writeFile(join(inputPath, "academicData.json"), bytes);
                await writeFile(
                    join(inputPath, "manifest.json"),
                    JSON.stringify({
                        protocol: "pomi.academic-data.snapshot",
                        version: 3,
                        snapshotId,
                        partition: {
                            year,
                            semester: 1,
                            instituteCode: institute
                        },
                        status: "COMPLETE",
                        components: {
                            academicData: {
                                status: "COMPLETE",
                                schemaVersion: 3,
                                path: "academicData.json",
                                sha256: createHash("sha256")
                                    .update(bytes)
                                    .digest("hex"),
                                records: 1
                            }
                        }
                    })
                );
                const runId = randomUUID();
                context = {
                    prisma: db,
                    inputPath,
                    runId,
                    auditContext: {
                        source: "injection",
                        runId,
                        injectionName: "academic-data-snapshot",
                        mode: "inject"
                    },
                    logger
                };
                return snapshotId;
            }
            await snapshot([999999]);
            await assert.rejects(
                injectAcademicDataSnapshot(context!),
                /reserva desconhecido/
            );
            assert.equal(
                (await db.class.findUniqueOrThrow({ where: { id: b.id } }))
                    .isActive,
                true
            );
            await snapshot();
            await db.$executeRawUnsafe(
                `CREATE OR REPLACE FUNCTION data.academic_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'academic-test-atomic-failure'; END $$`
            );
            await db.$executeRawUnsafe(
                `CREATE TRIGGER academic_test_fail BEFORE INSERT ON data."ClassSchedule" FOR EACH ROW EXECUTE FUNCTION data.academic_test_fail()`
            );
            try {
                await assert.rejects(
                    injectAcademicDataSnapshot(context!),
                    /academic-test-atomic-failure/
                );
                assert.equal(
                    await db.unit.count({ where: { code: institute } }),
                    1
                );
                assert.equal(
                    await db.professor.count({
                        where: { name: newProfessorName }
                    }),
                    0
                );
                assert.equal(
                    (await db.class.findUniqueOrThrow({ where: { id: b.id } }))
                        .isActive,
                    true
                );
                assert.equal(
                    (
                        await db.classSchedule.findUniqueOrThrow({
                            where: { id: schedule.id }
                        })
                    ).isActive,
                    true
                );
            } finally {
                await db.$executeRawUnsafe(
                    `DROP TRIGGER academic_test_fail ON data."ClassSchedule"`
                );
                await db.$executeRawUnsafe(
                    `DROP FUNCTION data.academic_test_fail()`
                );
            }
            const id = await snapshot();
            await injectAcademicDataSnapshot(context!, { dryRun: true });
            assert.equal(await db.dataSnapshot.count({ where: { id } }), 0);
            assert.equal(
                (
                    await db.classSchedule.findUniqueOrThrow({
                        where: { id: schedule.id }
                    })
                ).isActive,
                true
            );
            const preview = JSON.parse(
                await readFile(join(context!.inputPath, "preview.json"), "utf8")
            );
            assert.equal(preview.version, 2);
            assert.ok(
                preview.changes.some(
                    (change: { operation: string }) =>
                        change.operation === "delete"
                )
            );
            await db.class.update({
                where: { id: a.id },
                data: { code: "TEMP" }
            });
            await assert.rejects(
                injectAcademicDataSnapshot(context!, {
                    expectedPlanHash: preview.planHash
                }),
                /divergiu da prévia/
            );
            await db.class.update({ where: { id: a.id }, data: { code: "A" } });
            await db.$executeRawUnsafe(
                `CREATE OR REPLACE FUNCTION data.academic_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'academic-test-delete-failure'; END $$`
            );
            await db.$executeRawUnsafe(
                `CREATE TRIGGER academic_test_fail BEFORE DELETE ON data."Class" FOR EACH ROW EXECUTE FUNCTION data.academic_test_fail()`
            );
            try {
                await assert.rejects(
                    injectAcademicDataSnapshot(context!),
                    /academic-test-delete-failure/
                );
                assert.equal(
                    (
                        await db.classSchedule.findUniqueOrThrow({
                            where: { id: deletedSchedule.id }
                        })
                    ).classId,
                    b.id
                );
                assert.equal(await db.dataSnapshot.count({ where: { id } }), 0);
                assert.equal(
                    (
                        await db.class.findUniqueOrThrow({
                            where: { id: planned.id }
                        })
                    ).isActive,
                    true
                );
            } finally {
                await db.$executeRawUnsafe(
                    `DROP TRIGGER academic_test_fail ON data."Class"`
                );
                await db.$executeRawUnsafe(
                    `DROP FUNCTION data.academic_test_fail()`
                );
            }
            await db.course.update({
                where: { id: course.id },
                data: { unitId: otherUnit.id }
            });
            await assert.rejects(
                injectAcademicDataSnapshot(context!),
                /Instituto da disciplina diverge/
            );
            await db.course.update({
                where: { id: course.id },
                data: { unitId: unit.id }
            });
            const loaded = await loadAcademicPartition(context!);
            await beginSnapshotPersistence(context!, loaded.manifest, {
                workflow: "academic-data",
                partitionKey: `${year}-1-${institute}`
            });
            await injectAcademicDataSnapshot(context!, {
                expectedStateHash: preview.beforeHash
            });
            for (const retained of [
                planned,
                evaluated,
                attemptOnly,
                absenceOnly
            ])
                assert.equal(
                    (
                        await db.class.findUniqueOrThrow({
                            where: { id: retained.id }
                        })
                    ).isActive,
                    false
                );
            assert.equal(
                await db.class.findUnique({ where: { id: vanished.id } }),
                null
            );
            assert.equal(
                (
                    await db.class.findUniqueOrThrow({
                        where: { id: outside.id }
                    })
                ).isActive,
                true
            );
            assert.equal(
                (
                    await db.class.findUniqueOrThrow({
                        where: { id: outsidePeriod.id }
                    })
                ).isActive,
                true
            );

            assert.equal(
                await db.class.findUnique({ where: { id: b.id } }),
                null
            );
            assert.equal(
                await db.class.findUnique({ where: { id: other.id } }),
                null
            );
            assert.equal(
                (
                    await db.classSchedule.findUniqueOrThrow({
                        where: { id: schedule.id }
                    })
                ).isActive,
                false
            );
            assert.equal(
                await db.classSchedule.findUnique({ where: { id: unused.id } }),
                null
            );
            assert.equal(
                await db.studentAbsence.count({
                    where: { classScheduleId: schedule.id }
                }),
                1
            );
            assert.equal(
                (
                    await db.course.findUniqueOrThrow({
                        where: { id: course.id }
                    })
                ).credits,
                6
            );
            assert.equal(
                (
                    await db.course.findUniqueOrThrow({
                        where: { id: course.id }
                    })
                ).name,
                "Nome do catálogo"
            );
            assert.equal(
                (
                    await db.studyPeriod.findUniqueOrThrow({
                        where: { id: period.id }
                    })
                ).startDate
                    .toISOString()
                    .slice(0, 10),
                `${year}-03-01`
            );
            assert.equal(
                await db.course.count({
                    where: { code: { in: [code, `F ${code.slice(1)}`] } }
                }),
                1
            );
            const firstSchedules = await db.classSchedule.findMany({
                where: { classId: a.id },
                orderBy: { id: "asc" }
            });
            await injectAcademicDataSnapshot(context!);
            assert.deepEqual(
                await db.classSchedule.findMany({
                    where: { classId: a.id },
                    orderBy: { id: "asc" }
                }),
                firstSchedules
            );
            assert.equal(
                (await db.dataSnapshot.findUniqueOrThrow({ where: { id } }))
                    .status,
                "PUBLISHED"
            );
            assert.deepEqual(
                JSON.parse(
                    await readFile(
                        join(context!.inputPath, "reconciliation.json"),
                        "utf8"
                    )
                ).changes,
                []
            );
            const savedSnapshot = await db.dataSnapshot.findUniqueOrThrow({
                where: { id }
            });
            const savedProducer = savedSnapshot.producer as {
                reconciliation: { version: number };
            };
            await db.dataSnapshot.update({
                where: { id },
                data: {
                    producer: {
                        ...savedProducer,
                        reconciliation: {
                            ...savedProducer.reconciliation,
                            version: 1
                        }
                    }
                }
            });
            await assert.rejects(
                rollbackAcademicPartition(context!, id),
                /sem aplicação reversível/
            );
            await db.dataSnapshot.update({
                where: { id },
                data: { producer: savedProducer }
            });
            await db.class.create({
                data: {
                    id: b.id,
                    code: "COLLISION",
                    courseId: course.id,
                    studyPeriodId: otherPeriod.id
                }
            });
            await assert.rejects(
                rollbackAcademicPartition(context!, id),
                /ID de turma reutilizado/
            );
            await db.class.delete({ where: { id: b.id } });
            await db.classSchedule.create({
                data: {
                    id: deletedSchedule.id,
                    classId: outsidePeriod.id,
                    roomId: room.id,
                    dayOfWeek: "FRIDAY",
                    start: "08:00",
                    end: "10:00"
                }
            });
            await assert.rejects(
                rollbackAcademicPartition(context!, id),
                /ID de horário reutilizado/
            );
            assert.equal(
                await db.class.findUnique({ where: { id: b.id } }),
                null
            );
            await db.classSchedule.delete({
                where: { id: deletedSchedule.id }
            });
            await rollbackAcademicPartition(context!, id);
            assert.equal(
                (
                    await db.classSchedule.findUniqueOrThrow({
                        where: { id: deletedSchedule.id }
                    })
                ).classId,
                b.id
            );
            assert.equal(
                (
                    await db.class.findUniqueOrThrow({
                        where: { id: vanished.id }
                    })
                ).isActive,
                true
            );

            assert.equal(
                (await db.class.findUniqueOrThrow({ where: { id: b.id } }))
                    .isActive,
                true
            );
            assert.equal(
                (
                    await db.classSchedule.findUniqueOrThrow({
                        where: { id: unused.id }
                    })
                ).isActive,
                true
            );
            assert.equal(
                (
                    await db.classSchedule.findUniqueOrThrow({
                        where: { id: schedule.id }
                    })
                ).isActive,
                true
            );
            assert.equal(
                await db.studentAbsence.count({
                    where: { classScheduleId: schedule.id }
                }),
                1
            );
            assert.equal(
                (
                    await db.class.findUniqueOrThrow({
                        where: { id: a.id },
                        include: { professors: true }
                    })
                ).professors[0].id,
                oldProfessor.id
            );
            const emptyId = await snapshot([], true);
            await injectAcademicDataSnapshot(context!);
            assert.equal(
                (await db.class.findUniqueOrThrow({ where: { id: a.id } }))
                    .isActive,
                false
            );
            assert.equal(
                await db.class.findUnique({ where: { id: b.id } }),
                null
            );
            assert.equal(
                await db.class.findUnique({ where: { id: other.id } }),
                null
            );
            assert.equal(
                (
                    await db.classSchedule.findUniqueOrThrow({
                        where: { id: schedule.id }
                    })
                ).isActive,
                false
            );
            await snapshot();
            await injectAcademicDataSnapshot(context!);
            assert.equal(
                (await db.class.findUniqueOrThrow({ where: { id: a.id } }))
                    .isActive,
                true
            );
            await assert.rejects(
                rollbackAcademicPartition(context!, emptyId),
                /estado posterior mudou/
            );
            const reappliedId = await snapshot();
            await injectAcademicDataSnapshot(context!);
            await db.class.update({
                where: { id: a.id },
                data: { code: "A2" }
            });
            await assert.rejects(
                injectAcademicDataSnapshot(context!),
                /novo snapshot/
            );
            await assert.rejects(
                rollbackAcademicPartition(context!, reappliedId),
                /estado posterior mudou/
            );
        } finally {
            if (fixtureUserId) {
                await db.periodPlanning.deleteMany({
                    where: { userId: fixtureUserId }
                });
                await db.user.deleteMany({ where: { id: fixtureUserId } });
            }
            if (fixturePrincipalId)
                await db.principal.deleteMany({
                    where: { id: fixturePrincipalId }
                });
            if (fixturePeriodId) {
                const periodIds = [
                    fixturePeriodId,
                    ...(extraPeriodId ? [extraPeriodId] : [])
                ];
                await db.classSchedule.deleteMany({
                    where: { class: { studyPeriodId: { in: periodIds } } }
                });
                await db.class.deleteMany({
                    where: { studyPeriodId: { in: periodIds } }
                });
                await db.studyPeriod.deleteMany({
                    where: { id: { in: periodIds } }
                });
            }
            if (fixtureCourseId)
                await db.course.deleteMany({
                    where: { id: { in: [fixtureCourseId, ...extraCourseIds] } }
                });
            await db.dataSnapshot.deleteMany({
                where: { partitionKey: `${year}-1-${institute}` }
            });
            await db.professor.deleteMany({
                where: { name: { in: [oldProfessorName, newProfessorName] } }
            });
            await db.room.deleteMany({ where: { code: roomCode } });
            await db.unit.deleteMany({
                where: { code: { in: [institute, `${institute}O`] } }
            });
            await db.$disconnect();
            await rm(directory, { recursive: true, force: true });
        }
    }
);
