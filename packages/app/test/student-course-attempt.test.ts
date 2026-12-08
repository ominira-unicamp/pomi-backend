import IO from "#/modules/planning/student-course-attempt/StudentCourseAttempt.contract.js";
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
