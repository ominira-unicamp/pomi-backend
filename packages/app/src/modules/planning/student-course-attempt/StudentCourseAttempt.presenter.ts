import { canonicalUserId } from "#/modules/identity/UserContext.js";
import type IO from "#/modules/planning/student-course-attempt/StudentCourseAttempt.contract.js";
import type z from "zod";
import { type PrismaStudentCoursePayload } from "./StudentCourseAttempt.queries.js";
import { resolveAttemptEvaluationMode } from "./StudentCourseAttempt.rules.js";

function buildStudentCourseAttempt(
    attempt: PrismaStudentCoursePayload
): z.infer<typeof IO.schema> {
    const {
        course: { catalogCourses, ...courseData },
        user,
        userId: _userId,
        studyPeriod: storedStudyPeriod,
        class: classData,
        studyPeriodId: _storedStudyPeriodId,
        grade,
        createdAt,
        updatedAt,
        ...rest
    } = attempt;
    const resolvedStudyPeriod = classData?.studyPeriod ?? storedStudyPeriod;
    if (!resolvedStudyPeriod)
        throw new Error(
            `Student course attempt ${attempt.id} has no study period`
        );
    const evaluationMode = resolveAttemptEvaluationMode(
        rest.status,
        catalogCourses.find(
            (item) => item.catalog.year === resolvedStudyPeriod.year
        )?.evaluation
    );
    return {
        ...rest,
        userId: canonicalUserId(user),
        studyPeriodId: resolvedStudyPeriod.id,
        grade: grade === null ? null : Number(grade),
        createdAt: createdAt.toISOString(),
        updatedAt: updatedAt.toISOString(),
        evaluationMode,
        studyPeriod: {
            id: resolvedStudyPeriod.id,
            year: resolvedStudyPeriod.year,
            yearPeriod: resolvedStudyPeriod.yearPeriod
        },
        course: courseData,
        class: classData
            ? {
                  isActive: classData.isActive,
                  id: classData.id,
                  code: classData.code,
                  professors: classData.professors
              }
            : null
    };
}

export default {
    build: buildStudentCourseAttempt
};
