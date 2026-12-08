import assert from "node:assert/strict";
import test from "node:test";

import IO from "#/modules/planning/student-history-import/StudentHistoryImport.contract.js";
import { createStudentHistoryImportService } from "#/modules/planning/student-history-import/StudentHistoryImport.service.js";

const enrolledHistory = {
    format: "pomi-student-history" as const,
    version: 1 as const,
    student: { ra: "123456" },
    semesters: [
        {
            year: 2026,
            yearPeriod: "SECOND_SEMESTER" as const,
            courses: [
                {
                    code: "MC202",
                    name: "Estruturas de Dados",
                    classCode: "A",
                    grade: null,
                    workloadHours: 60,
                    credits: 4,
                    status: "ENROLLED" as const
                }
            ]
        }
    ]
};

test("accepts enrolled courses in a student history import", () => {
    assert.equal(
        IO.importHistory.request.safeParse({
            path: { userId: "1" },
            body: enrolledHistory
        }).success,
        true
    );
});

test("imports an enrolled course attempt without a Student", async () => {
    let createdData: unknown;
    const transaction = {
        studentCourseAttempt: {
            findFirst: async () => null,
            create: async ({ data }: { data: unknown }) => {
                createdData = data;
            }
        }
    };
    const service = createStudentHistoryImportService({
        prisma: {
            user: {
                findUnique: async () => ({ student: null })
            },
            studyPeriod: {
                findMany: async () => [
                    {
                        id: 10,
                        year: 2026,
                        yearPeriod: "SECOND_SEMESTER"
                    }
                ]
            },
            course: {
                findMany: async () => [{ id: 20, code: "MC202" }]
            },
            class: {
                findMany: async () => [
                    { id: 30, code: "A", courseId: 20, studyPeriodId: 10 }
                ]
            },
            catalogCourse: {
                findMany: async () => [
                    {
                        courseId: 20,
                        evaluation: "GRADE_AND_ATTENDANCE",
                        catalog: { year: 2026 }
                    }
                ]
            },
            $transaction: async (
                action: (tx: typeof transaction) => Promise<unknown>
            ) => action(transaction)
        } as never
    });

    const result = await service.import(1, enrolledHistory);

    assert.equal(result.isOk(), true);
    if (result.isOk())
        assert.deepEqual(result.value, {
            created: 1,
            updated: 0,
            skipped: 0,
            warnings: []
        });
    assert.deepEqual(createdData, {
        userId: 1,
        courseId: 20,
        studyPeriodId: null,
        classId: 30,
        status: "ENROLLED",
        grade: null,
        origin: "REGULAR"
    });
});

test("history import rejects only a missing user", async () => {
    const { toStudentHistoryImportProblem } =
        await import("#/modules/planning/student-history-import/StudentHistoryImport.problems.js");
    const user = null;
    const service = createStudentHistoryImportService({
        prisma: { user: { findUnique: async () => user } } as never
    });
    const failure = (
        await service.import(1, enrolledHistory)
    )._unsafeUnwrapErr();
    assert.equal(failure.kind, "user-not-found");
    const problem = toStudentHistoryImportProblem(failure);
    assert.equal(problem.type, "urn:pomi:problem:resource-not-found");
});

test("history contracts preserve transfer provenance and numerical failures", () => {
    const input = {
        ...enrolledHistory,
        semesters: [
            {
                ...enrolledHistory.semesters[0],
                courses: [
                    {
                        ...enrolledHistory.semesters[0].courses[0],
                        status: "FAILED_BY_GRADE",
                        grade: 3,
                        origin: "REGULAR"
                    }
                ]
            }
        ]
    };
    const parsed = IO.importHistory.request.parse({
        path: { userId: "1" },
        body: input
    });
    assert.equal(parsed.body.semesters[0].courses[0].origin, "REGULAR");
    assert.equal(parsed.body.semesters[0].courses[0].credits, 4);
    assert.equal(parsed.body.semesters[0].courses[0].status, "FAILED_BY_GRADE");
});

test("imported credits remain informational and are not mapped to attempts", async () => {
    const { planStudentHistoryImport } =
        await import("#/modules/planning/student-history-import/StudentHistoryImport.rules.js");
    const facts = {
        periods: [
            { id: 10, year: 2026, yearPeriod: "SECOND_SEMESTER" as const }
        ],
        courses: [{ id: 20, code: "MC202" }],
        classes: [{ id: 30, code: "A", courseId: 20, studyPeriodId: 10 }],
        catalogCourses: [
            {
                courseId: 20,
                evaluation: "GRADE_AND_ATTENDANCE" as const,
                catalog: { year: 2026 }
            }
        ]
    };
    const result = planStudentHistoryImport(
        [
            {
                ...enrolledHistory.semesters[0],
                courses: [
                    {
                        ...enrolledHistory.semesters[0].courses[0],
                        credits: null
                    }
                ]
            }
        ],
        facts
    );
    assert.equal(result.rows.length, 1);
    assert.equal("creditsOverride" in result.rows[0], false);
});

test("history import accepts attendance approval when the period catalog also grades", async () => {
    const { planStudentHistoryImport } =
        await import("#/modules/planning/student-history-import/StudentHistoryImport.rules.js");
    const result = planStudentHistoryImport(
        [
            {
                year: 2026,
                yearPeriod: "SECOND_SEMESTER",
                courses: [
                    {
                        code: "MC202",
                        status: "APPROVED_BY_ATTENDANCE",
                        grade: null
                    }
                ]
            }
        ],
        {
            periods: [{ id: 10, year: 2026, yearPeriod: "SECOND_SEMESTER" }],
            courses: [{ id: 20, code: "MC202" }],
            classes: [],
            catalogCourses: [
                {
                    courseId: 20,
                    evaluation: "GRADE_AND_ATTENDANCE",
                    catalog: { year: 2026 }
                }
            ]
        }
    );

    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.status, "APPROVED_BY_ATTENDANCE");
    assert.deepEqual(result.warnings, []);
});
