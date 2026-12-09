import IO from "#/modules/planning/student-course-attempt/StudentCourseAttempt.contract.js";
import presenter from "#/modules/planning/student-course-attempt/StudentCourseAttempt.presenter.js";
import type { PrismaStudentCoursePayload } from "#/modules/planning/student-course-attempt/StudentCourseAttempt.queries.js";
import {
    isAttemptApprovedForPrerequisite,
    validateAttemptFacts
} from "#/modules/planning/student-course-attempt/StudentCourseAttempt.rules.js";
import assert from "node:assert/strict";
import test from "node:test";

test("declares assessment-specific course attempt statuses", () => {
    assert.equal(
        IO.create.request.safeParse({
            path: { userId: "1" },
            body: {
                courseId: 2,
                status: "SUFFICIENT"
            }
        }).success,
        true
    );
    assert.equal(
        IO.create.request.safeParse({
            path: { userId: "1" },
            body: {
                courseId: 2,
                status: "APPROVED_BY_PROFICIENCY"
            }
        }).success,
        true
    );
    assert.equal(
        IO.create.request.safeParse({
            path: { userId: "1" },
            body: {
                courseId: 2,
                status: "COMPLETED"
            }
        }).success,
        false
    );
    assert.equal(
        IO.create.request.safeParse({
            path: { userId: "1" },
            body: {
                courseId: 2,
                evaluationMode: "ATTENDANCE",
                status: "APPROVED_BY_ATTENDANCE"
            }
        }).success,
        false
    );
});

test("identifies only approved outcomes as prerequisite satisfiers", () => {
    assert.equal(isAttemptApprovedForPrerequisite("APPROVED"), true);
    assert.equal(
        isAttemptApprovedForPrerequisite("APPROVED_BY_ATTENDANCE"),
        true
    );
    assert.equal(
        isAttemptApprovedForPrerequisite("APPROVED_BY_PROFICIENCY"),
        true
    );
    assert.equal(isAttemptApprovedForPrerequisite("SUFFICIENT"), true);
    assert.equal(isAttemptApprovedForPrerequisite("FAILED_BY_GRADE"), false);
    assert.equal(isAttemptApprovedForPrerequisite("DROPPED"), false);
});

test("requires a study period for attempts without a class", () => {
    const facts = {
        courseFound: true,
        periodFound: true,
        classData: null,
        catalogCourse: { evaluation: "GRADE_AND_ATTENDANCE" as const }
    };
    const withoutPeriod = validateAttemptFacts(
        {
            courseId: 2,
            status: "APPROVED",
            grade: 8
        },
        facts
    );
    assert.equal(withoutPeriod.isErr(), true);
    if (withoutPeriod.isErr())
        assert.deepEqual(withoutPeriod.error.fields[0]?.path, [
            "studyPeriodId"
        ]);

    const withPeriod = validateAttemptFacts(
        {
            courseId: 2,
            studyPeriodId: 10,
            status: "APPROVED",
            grade: 8
        },
        facts
    );
    assert.equal(withPeriod.isOk(), true);
});

for (const withClass of [false, true]) {
    for (const status of ["ENROLLED", "APPROVED", "SUFFICIENT"] as const) {
        test(`accepts ${status} without a catalog assessment, withClass=${withClass}`, () => {
            const result = validateAttemptFacts(
                {
                    courseId: 2,
                    studyPeriodId: 10,
                    ...(withClass ? { classId: 3 } : {}),
                    status,
                    grade: status === "APPROVED" ? 8 : null
                },
                {
                    courseFound: true,
                    periodFound: true,
                    classData: withClass
                        ? { courseId: 2, studyPeriod: { id: 10, year: 1998 } }
                        : null,
                    catalogCourse: null
                }
            );
            assert.ok(result.isOk());
            if (result.isOk())
                assert.equal(
                    result.value.evaluationMode,
                    status === "SUFFICIENT" ? "CONCEPT" : "GRADE_AND_ATTENDANCE"
                );
        });
    }
}

test("preserves grade restrictions without a catalog assessment", () => {
    for (const status of [
        "ENROLLED",
        "DROPPED",
        "SUFFICIENT",
        "APPROVED_BY_PROFICIENCY"
    ] as const) {
        assert.ok(
            validateAttemptFacts(
                { courseId: 2, studyPeriodId: 10, status, grade: 8 },
                {
                    courseFound: true,
                    periodFound: true,
                    classData: null,
                    catalogCourse: { evaluation: null }
                }
            ).isErr()
        );
    }
    assert.ok(
        validateAttemptFacts(
            { courseId: 2, studyPeriodId: 10, status: "APPROVED", grade: 8 },
            {
                courseFound: true,
                periodFound: true,
                classData: null,
                catalogCourse: { evaluation: "CONCEPT" }
            }
        ).isErr()
    );
});

test("presents attempts without a matching catalog assessment", () => {
    const attempt = {
        id: 1,
        userId: 1,
        user: { id: 1, studentId: null },
        courseId: 2,
        course: {
            id: 2,
            code: "MC102",
            name: "Algoritmos",
            credits: 6,
            unit: { id: 1, code: "IC" },
            catalogCourses: [
                { catalog: { year: 2026 }, evaluation: "ATTENDANCE" }
            ]
        },
        studyPeriodId: 10,
        studyPeriod: { id: 10, year: 1998, yearPeriod: "FIRST_SEMESTER" },
        classId: null,
        class: null,
        status: "ENROLLED",
        grade: null,
        origin: "REGULAR",
        isFromOtherAdmission: false,
        createdAt: new Date("2026-01-01"),
        updatedAt: new Date("2026-01-01")
    } satisfies PrismaStudentCoursePayload;
    assert.equal(
        presenter.build(attempt).evaluationMode,
        "GRADE_AND_ATTENDANCE"
    );
    assert.equal(
        presenter.build({ ...attempt, status: "SUFFICIENT" }).evaluationMode,
        "CONCEPT"
    );
    assert.equal(
        presenter.build({
            ...attempt,
            course: { ...attempt.course, catalogCourses: [] }
        }).studyPeriodId,
        10
    );
});

test("accepts occurrence origin and the other-admission marker", () => {
    const base = {
        courseId: 2,
        status: "APPROVED",
        grade: 8
    };
    const parsed = IO.create.request.parse({
        path: { userId: "1" },
        body: {
            ...base,
            origin: "CREDIT_TRANSFER",
            isFromOtherAdmission: true
        }
    });
    assert.equal(parsed.body.origin, "CREDIT_TRANSFER");
    assert.equal(parsed.body.isFromOtherAdmission, true);
    assert.equal(
        IO.create.request.safeParse({
            path: { userId: "1" },
            body: { ...base, admissionKey: "2023" }
        }).success,
        false
    );
});
