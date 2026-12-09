import { normalizeProfessorName, YearPeriods, type Prisma } from "@pomi/db";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withAuditTransaction } from "../audit-context.js";
import {
    beginSnapshotPersistence,
    publishSnapshot,
    readSnapshotManifest,
    retainSnapshots,
    snapshotComponentPaths,
    type SnapshotManifest
} from "../snapshots.js";
import {
    academicStateHash,
    validateAcademicPartition,
    type AcademicPartition
} from "./AcademicPartition.js";
import type { InjectionContext } from "./InjectionTypes.js";
import { legacyCourseCode, normalizeCourseCode } from "./course-code.js";
import { unwrapScrapeData } from "./scrape-input.js";

const weekdays = [
    "Segunda",
    "Terça",
    "Quarta",
    "Quinta",
    "Sexta",
    "Sábado",
    "Domingo"
];
const days = [
    "MONDAY",
    "TUESDAY",
    "WEDNESDAY",
    "THURSDAY",
    "FRIDAY",
    "SATURDAY",
    "SUNDAY"
] as const;
const selection = {
    course: { select: { code: true, unitId: true } },
    professors: { select: { id: true }, orderBy: { id: "asc" as const } },
    reservationPrograms: { orderBy: { programId: "asc" as const } },
    classSchedules: {
        include: { _count: { select: { studentAbsences: true } } },
        orderBy: { id: "asc" as const }
    },
    periodPlannings: { select: { id: true }, orderBy: { id: "asc" as const } },
    studentCourseAttempts: {
        select: { id: true },
        orderBy: { id: "asc" as const }
    },
    professorEvaluations: {
        select: { id: true },
        orderBy: { id: "asc" as const }
    },
    _count: {
        select: {
            periodPlannings: true,
            studentCourseAttempts: true,
            professorEvaluations: true
        }
    }
} satisfies Prisma.ClassInclude;

async function partitionState(
    tx: Prisma.TransactionClient,
    studyPeriodId: number,
    instituteCode: string,
    courseCodes: string[]
) {
    return tx.class.findMany({
        where: {
            studyPeriodId,
            OR: [
                { course: { unit: { code: instituteCode } } },
                { course: { code: { in: courseCodes } } }
            ]
        },
        include: selection,
        orderBy: { id: "asc" }
    });
}
type PartitionState = Awaited<ReturnType<typeof partitionState>>;
function scheduleKey(item: {
    roomId: number;
    dayOfWeek: string;
    start: string;
    end: string;
}) {
    return `${item.roomId}:${item.dayOfWeek}:${item.start}:${item.end}`;
}

export type AcademicReconciliationOptions = {
    dryRun?: boolean;
    expectedStateHash?: string;
    expectedPlanHash?: string;
};

export async function reconcileAcademicPartition(
    context: InjectionContext,
    manifest: SnapshotManifest,
    data: AcademicPartition,
    options: AcademicReconciliationOptions = {}
) {
    if (options.dryRun !== undefined && typeof options.dryRun !== "boolean")
        throw new Error("dryRun deve ser booleano");
    for (const hash of [options.expectedStateHash, options.expectedPlanHash])
        if (hash !== undefined && !/^[a-f0-9]{64}$/.test(hash))
            throw new Error("Hash de prévia inválido");
    const institute = data.institutes[0];
    const partitionKey = `${data.year}-${data.semester}-${institute.code}`;
    const courseCodes = [
        ...new Set(
            institute.courses.flatMap((course) => [
                course.code,
                legacyCourseCode(course.code)
            ])
        )
    ].sort();
    let report: Record<string, unknown> | undefined;
    const dryRun = new Error("academic-preview-rollback");
    try {
        await withAuditTransaction(
            context.prisma,
            { ...context.auditContext, snapshotId: manifest.snapshotId },
            async (tx) => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(708046, 1)`;
                await tx.$executeRaw`LOCK TABLE data."Class", data."ClassSchedule", data."_ClassToProfessor", data."ClassReservation" IN SHARE ROW EXCLUSIVE MODE`;
                const period = await tx.studyPeriod.upsert({
                    where: {
                        year_yearPeriod: {
                            year: data.year,
                            yearPeriod:
                                data.semester === 1
                                    ? YearPeriods.FIRST_SEMESTER
                                    : YearPeriods.SECOND_SEMESTER
                        }
                    },
                    create: {
                        year: data.year,
                        yearPeriod:
                            data.semester === 1
                                ? YearPeriods.FIRST_SEMESTER
                                : YearPeriods.SECOND_SEMESTER,
                        startDate: new Date(
                            `${data.year}-${data.semester === 1 ? "02" : "08"}-01T00:00:00Z`
                        )
                    },
                    update: {}
                });
                const before = await partitionState(
                    tx,
                    period.id,
                    institute.code,
                    courseCodes
                );
                const beforeHash = academicStateHash(before);
                const persisted = await tx.dataSnapshot.findUnique({
                    where: { id: manifest.snapshotId }
                });
                const persistedReport = (
                    persisted?.producer as Record<string, unknown> | null
                )?.reconciliation as
                    | { version?: number; afterHash?: string }
                    | undefined;
                if (
                    persistedReport &&
                    (persisted?.status !== "PUBLISHED" ||
                        persistedReport.version !== 2 ||
                        persistedReport.afterHash !== beforeHash)
                )
                    throw new Error(
                        "Snapshot já aplicado ou revertido: obtenha um novo snapshot"
                    );

                if (
                    options.expectedPlanHash &&
                    options.expectedPlanHash !==
                        academicStateHash({ beforeHash, data })
                )
                    throw new Error("Fonte ou estado divergiu da prévia");
                if (
                    options.expectedStateHash &&
                    options.expectedStateHash !== beforeHash
                )
                    throw new Error("Estado divergiu da prévia");
                const byKey = new Map<string, PartitionState[number]>();
                for (const item of before) {
                    const key = `${normalizeCourseCode(item.course.code)}:${item.code}`;
                    if (byKey.has(key))
                        throw new Error(`Identidade de turma ambígua: ${key}`);
                    byKey.set(key, item);
                }
                const programs = new Map(
                    (
                        await tx.program.findMany({
                            select: { id: true, code: true }
                        })
                    ).map((item) => [item.code, item.id])
                );
                for (const course of institute.courses)
                    for (const item of course.classes)
                        for (const code of item.reservations)
                            if (!programs.has(code))
                                throw new Error(
                                    `Programa de reserva desconhecido: ${code}`
                                );
                const unit = await tx.unit.upsert({
                    where: { code: institute.code },
                    create: { code: institute.code, name: institute.name },
                    update: {}
                });
                const existingProfessors = await tx.professor.findMany();
                const requestedProfessorNames = new Set(
                    institute.courses.flatMap((course) =>
                        course.classes.flatMap((item) =>
                            item.professors.map(normalizeProfessorName)
                        )
                    )
                );
                const professors = new Map<
                    string,
                    (typeof existingProfessors)[number]
                >();
                for (const professor of existingProfessors) {
                    const name = normalizeProfessorName(professor.name);
                    if (
                        professors.has(name) &&
                        requestedProfessorNames.has(name)
                    )
                        throw new Error(
                            `Identidade de professor ambígua: ${name}`
                        );
                    professors.set(name, professor);
                }
                const rooms = new Map(
                    (await tx.room.findMany()).map((item) => [item.code, item])
                );
                const seen = new Set<string>();
                for (const course of institute.courses) {
                    const matches = await tx.course.findMany({
                        where: {
                            code: {
                                in: [
                                    ...new Set([
                                        course.code,
                                        legacyCourseCode(course.code)
                                    ])
                                ]
                            }
                        }
                    });
                    if (matches.length > 1)
                        throw new Error(
                            `Identidade de disciplina ambígua: ${course.code}`
                        );
                    if (matches[0] && matches[0].unitId !== unit.id)
                        throw new Error(
                            `Instituto da disciplina diverge do Caderno: ${course.code}`
                        );
                    const entity =
                        matches[0] ??
                        (await tx.course.create({
                            data: {
                                code: course.code,
                                name: course.name,
                                credits: course.credits,
                                unitId: unit.id
                            }
                        }));
                    for (const item of course.classes) {
                        const key = `${normalizeCourseCode(course.code)}:${item.name}`;
                        seen.add(key);
                        const existing = byKey.get(key);
                        const professorIds: number[] = [];
                        for (const name of item.professors) {
                            const normalized = normalizeProfessorName(name);
                            let professor = professors.get(normalized);
                            if (!professor)
                                professor = await tx.professor.create({
                                    data: { name }
                                });

                            professors.set(normalized, professor);
                            professorIds.push(professor.id);
                        }
                        const programIds = [
                            ...new Set(
                                item.reservations.map(
                                    (code) => programs.get(code)!
                                )
                            )
                        ].sort((a, b) => a - b);
                        const relation = {
                            createMany: {
                                data: programIds.map((programId) => ({
                                    programId
                                }))
                            }
                        };
                        const sameProfessors =
                            existing &&
                            JSON.stringify(
                                existing.professors.map((entry) => entry.id)
                            ) ===
                                JSON.stringify(
                                    [...new Set(professorIds)].sort(
                                        (a, b) => a - b
                                    )
                                );
                        const sameReservations =
                            existing &&
                            JSON.stringify(
                                existing.reservationPrograms.map(
                                    (entry) => entry.programId
                                )
                            ) === JSON.stringify(programIds);
                        const classEntity =
                            existing &&
                            existing.isActive &&
                            sameProfessors &&
                            sameReservations
                                ? existing
                                : existing
                                  ? await tx.class.update({
                                        where: { id: existing.id },
                                        data: {
                                            isActive: true,
                                            professors: sameProfessors
                                                ? undefined
                                                : {
                                                      set: [
                                                          ...new Set(
                                                              professorIds
                                                          )
                                                      ].map((id) => ({ id }))
                                                  },
                                            reservationPrograms:
                                                sameReservations
                                                    ? undefined
                                                    : {
                                                          deleteMany: {},
                                                          ...relation
                                                      }
                                        }
                                    })
                                  : await tx.class.create({
                                        data: {
                                            code: item.name,
                                            courseId: entity.id,
                                            studyPeriodId: period.id,
                                            isActive: true,
                                            professors: {
                                                connect: [
                                                    ...new Set(professorIds)
                                                ].map((id) => ({ id }))
                                            },
                                            reservationPrograms: relation
                                        }
                                    });
                        const wanted = new Map<
                            string,
                            {
                                roomId: number;
                                dayOfWeek: (typeof days)[number];
                                start: string;
                                end: string;
                            }
                        >();
                        for (const meeting of item.classes) {
                            let room = rooms.get(meeting.room);
                            if (!room) {
                                room = await tx.room.create({
                                    data: { code: meeting.room }
                                });
                                rooms.set(room.code, room);
                            }
                            const schedule = {
                                roomId: room.id,
                                dayOfWeek:
                                    days[weekdays.indexOf(meeting.weekday)],
                                ...meeting.time
                            };
                            wanted.set(scheduleKey(schedule), schedule);
                        }
                        await reconcileSchedules(
                            tx,
                            classEntity.id,
                            existing?.classSchedules ?? [],
                            wanted
                        );
                    }
                }
                for (const item of before) {
                    const key = `${normalizeCourseCode(item.course.code)}:${item.code}`;
                    if (seen.has(key)) continue;
                    await reconcileSchedules(
                        tx,
                        item.id,
                        item.classSchedules,
                        new Map()
                    );
                    if (hasPersonalReferences(item)) {
                        if (item.isActive)
                            await tx.class.update({
                                where: { id: item.id },
                                data: { isActive: false }
                            });
                    } else {
                        await tx.class.delete({ where: { id: item.id } });
                    }
                }
                const after = await partitionState(
                    tx,
                    period.id,
                    institute.code,
                    courseCodes
                );
                if (
                    persistedReport &&
                    persistedReport.afterHash !== academicStateHash(after)
                )
                    throw new Error(
                        "Snapshot já aplicado: obtenha um novo snapshot"
                    );
                report = {
                    version: 2,
                    studyPeriodId: period.id,
                    courseCodes,
                    snapshotId: manifest.snapshotId,
                    partitionKey,
                    instituteCode: institute.code,
                    dryRun: options.dryRun ?? false,
                    beforeHash,
                    planHash: academicStateHash({ beforeHash, data }),
                    afterHash: academicStateHash(after),
                    before,
                    after,
                    changes: reconciliationChanges(before, after),
                    statistics: {
                        courses: institute.courses.length,
                        classes: institute.courses.reduce(
                            (sum, course) => sum + course.classes.length,
                            0
                        ),
                        schedules: institute.courses.reduce(
                            (sum, course) =>
                                sum +
                                course.classes.reduce(
                                    (count, item) =>
                                        count + item.classes.length,
                                    0
                                ),
                            0
                        ),
                        professorAssignments: institute.courses.reduce(
                            (sum, course) =>
                                sum +
                                course.classes.reduce(
                                    (count, item) =>
                                        count + item.professors.length,
                                    0
                                ),
                            0
                        ),
                        reservationAssignments: institute.courses.reduce(
                            (sum, course) =>
                                sum +
                                course.classes.reduce(
                                    (count, item) =>
                                        count + item.reservations.length,
                                    0
                                ),
                            0
                        )
                    }
                };
                if (options.dryRun) throw dryRun;
                const transactionContext = { ...context, prisma: tx };
                await beginSnapshotPersistence(
                    transactionContext,
                    {
                        ...manifest,
                        producer: {
                            ...((manifest.producer as Record<
                                string,
                                unknown
                            >) ?? {}),
                            reconciliation: report
                        }
                    },
                    { workflow: "academic-data", partitionKey }
                );
                if (!persistedReport)
                    await tx.dataSnapshot.update({
                        where: { id: manifest.snapshotId },
                        data: {
                            producer: {
                                ...((manifest.producer as Prisma.InputJsonObject) ??
                                    {}),
                                reconciliation: report as Prisma.InputJsonObject
                            }
                        }
                    });
                await publishSnapshot(transactionContext, manifest, {
                    workflow: "academic-data",
                    partitionKey,
                    retain: false
                });
                await writeFile(
                    join(context.inputPath, "reconciliation.json"),
                    `${JSON.stringify(report, null, 2)}\n`
                );
            },
            { timeout: 600000, maxWait: 60000 }
        );
    } catch (error) {
        if (error !== dryRun) throw error;
    }
    if (options.dryRun)
        await writeFile(
            join(context.inputPath, "preview.json"),
            `${JSON.stringify(report, null, 2)}\n`
        );
    else
        await retainSnapshots(context, {
            workflow: "academic-data",
            partitionKey
        }).catch((error: unknown) =>
            context.logger.info(`Retenção pendente: ${String(error)}`)
        );
    context.logger.info(
        JSON.stringify({
            partitionKey,
            snapshotId: manifest.snapshotId,
            dryRun: options.dryRun ?? false,
            report: options.dryRun ? "preview.json" : "reconciliation.json"
        })
    );
}

async function reconcileSchedules(
    tx: Prisma.TransactionClient,
    classId: number,
    existing: PartitionState[number]["classSchedules"],
    wanted: Map<
        string,
        {
            roomId: number;
            dayOfWeek: (typeof days)[number];
            start: string;
            end: string;
        }
    >
) {
    for (const item of existing) {
        const key = scheduleKey(item);
        if (wanted.has(key)) {
            if (!item.isActive)
                await tx.classSchedule.update({
                    where: { id: item.id },
                    data: { isActive: true }
                });
            wanted.delete(key);
        } else if (item._count.studentAbsences) {
            if (item.isActive)
                await tx.classSchedule.update({
                    where: { id: item.id },
                    data: { isActive: false }
                });
        } else await tx.classSchedule.delete({ where: { id: item.id } });
    }
    for (const item of wanted.values())
        await tx.classSchedule.create({ data: { classId, ...item } });
}

export async function loadAcademicPartition(context: InjectionContext) {
    const manifest = await readSnapshotManifest(context.inputPath, {
        protocol: "pomi.academic-data.snapshot",
        version: 3,
        requiredComponents: ["academicData"]
    });
    if (manifest.components.academicData.schemaVersion !== 3)
        throw new Error("Versão acadêmica incompatível");
    const path = (
        await snapshotComponentPaths(context.inputPath, manifest)
    ).get("academicData");
    if (!path) throw new Error("Componente acadêmico ausente");
    const data = validateAcademicPartition(
        unwrapScrapeData(JSON.parse(await readFile(path, "utf8")))
    );
    if (
        manifest.partition.year !== data.year ||
        manifest.partition.semester !== data.semester ||
        manifest.partition.instituteCode !== data.institutes[0].code
    )
        throw new Error("Partição acadêmica incompatível");
    return { manifest, data };
}

export async function rollbackAcademicPartition(
    context: InjectionContext,
    snapshotId: string
) {
    const snapshot = await context.prisma.dataSnapshot.findUniqueOrThrow({
        where: { id: snapshotId }
    });
    const report = (snapshot.producer as Record<string, unknown> | null)
        ?.reconciliation as
        | {
              version: number;
              studyPeriodId: number;
              courseCodes: string[];
              instituteCode: string;
              partitionKey: string;
              afterHash: string;
              before: PartitionState;
              after: PartitionState;
          }
        | undefined;
    if (
        snapshot.workflow !== "academic-data" ||
        snapshot.status !== "PUBLISHED" ||
        !report ||
        report.version !== 2
    )
        throw new Error("Snapshot sem aplicação reversível");
    await withAuditTransaction(
        context.prisma,
        { ...context.auditContext, snapshotId },
        async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(708046, 1)`;
            await tx.$executeRaw`LOCK TABLE data."Class", data."ClassSchedule", data."_ClassToProfessor", data."ClassReservation" IN SHARE ROW EXCLUSIVE MODE`;
            const periodId = report.studyPeriodId;
            if (periodId === undefined)
                throw new Error("Aplicação sem turmas para reverter");
            const current = await partitionState(
                tx,
                periodId,
                report.instituteCode,
                report.courseCodes
            );
            if (academicStateHash(current) !== report.afterHash)
                throw new Error("Rollback recusado: estado posterior mudou");
            const oldIds = new Set(report.before.map((item) => item.id));
            for (const item of current) {
                if (!oldIds.has(item.id)) {
                    await tx.classSchedule.deleteMany({
                        where: { classId: item.id }
                    });
                    await tx.class.delete({ where: { id: item.id } });
                }
            }
            for (const item of report.before) {
                const applied = report.after.find(
                    (entry) => entry.id === item.id
                );
                if (
                    applied &&
                    academicStateHash(item) === academicStateHash(applied)
                )
                    continue;
                if (
                    !applied &&
                    (await tx.class.findUnique({ where: { id: item.id } }))
                )
                    throw new Error(
                        "Rollback recusado: ID de turma reutilizado"
                    );
                const restored = {
                    isActive: item.isActive,
                    professors: {
                        set: item.professors.map(({ id }) => ({ id }))
                    },
                    reservationPrograms: {
                        deleteMany: {},
                        createMany: {
                            data: item.reservationPrograms.map(
                                ({ programId }) => ({ programId })
                            )
                        }
                    }
                };
                if (applied)
                    await tx.class.update({
                        where: { id: item.id },
                        data: restored
                    });
                else
                    await tx.class.create({
                        data: {
                            id: item.id,
                            code: item.code,
                            courseId: item.courseId,
                            studyPeriodId: item.studyPeriodId,
                            isActive: item.isActive,
                            professors: {
                                connect: item.professors.map(({ id }) => ({
                                    id
                                }))
                            },
                            reservationPrograms: {
                                createMany: {
                                    data: item.reservationPrograms.map(
                                        ({ programId }) => ({ programId })
                                    )
                                }
                            }
                        }
                    });
                const oldScheduleIds = item.classSchedules.map(
                    (schedule) => schedule.id
                );
                await tx.classSchedule.deleteMany({
                    where: { classId: item.id, id: { notIn: oldScheduleIds } }
                });
                for (const schedule of item.classSchedules) {
                    const { _count: _count, ...values } = schedule;
                    const occupied = await tx.classSchedule.findUnique({
                        where: { id: values.id }
                    });
                    if (occupied && occupied.classId !== item.id)
                        throw new Error(
                            "Rollback recusado: ID de horário reutilizado"
                        );
                    await tx.classSchedule.upsert({
                        where: { id: values.id },
                        create: values,
                        update: { isActive: values.isActive }
                    });
                }
            }
            if (
                academicStateHash(
                    await partitionState(
                        tx,
                        periodId,
                        report.instituteCode,
                        report.courseCodes
                    )
                ) !== academicStateHash(report.before)
            )
                throw new Error("Rollback não restaurou o estado esperado");
            await tx.dataSnapshot.update({
                where: { id: snapshotId },
                data: {
                    status: "FAILED",
                    producer: {
                        ...(snapshot.producer as Prisma.InputJsonObject),
                        rollbackRunId: context.runId
                    }
                }
            });
            await tx.dataSnapshotComponent.updateMany({
                where: { snapshotId },
                data: { status: "FAILED" }
            });
            if (snapshot.jobRequestId)
                await tx.jobRequest.update({
                    where: { id: snapshot.jobRequestId },
                    data: {
                        status: "FAILED",
                        finishedAt: new Date(),
                        errorMessage: `Aplicação revertida pelo run ${context.runId}`
                    }
                });
        },
        { timeout: 600000, maxWait: 60000 }
    );
}

function reconciliationChanges(before: PartitionState, after: PartitionState) {
    return [
        ...before
            .filter((item) => !after.some((entry) => entry.id === item.id))
            .map((item) => ({
                key: `${normalizeCourseCode(item.course.code)}:${item.code}`,
                operation: "delete",
                changedFields: [] as string[]
            })),
        ...after.flatMap((item) => {
            const previous = before.find((entry) => entry.id === item.id);
            const changedFields: string[] = [];
            if (!previous)
                return [
                    {
                        key: `${normalizeCourseCode(item.course.code)}:${item.code}`,
                        operation: "create",
                        changedFields
                    }
                ];
            if (previous.isActive !== item.isActive)
                changedFields.push("isActive");
            if (
                academicStateHash(previous.professors) !==
                academicStateHash(item.professors)
            )
                changedFields.push("professors");
            if (
                academicStateHash(previous.reservationPrograms) !==
                academicStateHash(item.reservationPrograms)
            )
                changedFields.push("reservations");
            if (
                academicStateHash(previous.classSchedules) !==
                academicStateHash(item.classSchedules)
            )
                changedFields.push("schedules");
            return changedFields.length
                ? [
                      {
                          key: `${normalizeCourseCode(item.course.code)}:${item.code}`,
                          operation: !item.isActive
                              ? "inactivate"
                              : !previous.isActive
                                ? "reactivate"
                                : "update",
                          changedFields
                      }
                  ]
                : [];
        })
    ];
}

function hasPersonalReferences(item: PartitionState[number]) {
    return (
        item._count.periodPlannings > 0 ||
        item._count.studentCourseAttempts > 0 ||
        item._count.professorEvaluations > 0 ||
        item.classSchedules.some(
            (schedule) => schedule._count.studentAbsences > 0
        )
    );
}
