import IO from "#/modules/academic/course/Course.contract.js";
import courseEntity from "#/modules/academic/course/Course.entity.js";
import assert from "node:assert/strict";
import test from "node:test";

test("omits catalog relations from course responses and selections", () => {
    const course = courseEntity.build({
        id: 10,
        code: "MC102",
        name: "Algoritmos",
        credits: 6,
        unitId: 1,
        unit: { code: "IC" },
        containment: null
    });

    assert.deepEqual(course, {
        id: 10,
        code: "MC102",
        name: "Algoritmos",
        credits: 6,
        prefix: "MC",
        unitId: 1,
        unitCode: "IC",
        containedIn: []
    });
    assert.equal(IO.schema.safeParse(course).success, true);
    assert.equal("catalogCourses" in courseEntity.selection.include, false);
    assert.equal("latestCatalogCourse" in course, false);
    assert.equal(
        IO.schema.safeParse({ ...course, latestCatalogCourse: {} }).success,
        false
    );
});

test("rejects removed latestCatalogCourse filters", () => {
    assert.equal(
        IO.list.request.safeParse({
            query: { filter: { latestCatalogCourse: { catalogYear: 2026 } } }
        }).success,
        false
    );
});
