import catalogCourseEntity from "#/modules/catalog/catalog-course/CatalogCourse.entity.js";
import assert from "node:assert/strict";
import test from "node:test";

const payload = {
    id: 1,
    catalogId: 2026,
    courseId: 10,
    name: "Disciplina",
    credits: null,
    coordinatorId: null,
    theoreticalHours: null,
    practicalHours: null,
    laboratoryHours: null,
    guidedActivityHours: null,
    distanceHours: null,
    guidedExtensionHours: null,
    practicalExtensionHours: null,
    weeks: null,
    weeklyClassHours: null,
    classroomHours: null,
    offeringPeriod: null,
    evaluation: null,
    finalExam: null,
    minimumAttendancePercent: null,
    syllabus: null,
    bibliography: null,
    sourceUrl: null,
    catalog: { id: 2026, year: 2026 },
    course: { id: 10, code: "MC102", credits: 6 },
    coordinator: null,
    prerequisites: []
} satisfies Record<string, unknown>;

test("usa créditos anuais e mantém fallback para créditos globais", () => {
    assert.equal(
        catalogCourseEntity.build({ ...payload, credits: 0 } as never).credits,
        0
    );
    assert.equal(catalogCourseEntity.build(payload as never).credits, 6);
});
