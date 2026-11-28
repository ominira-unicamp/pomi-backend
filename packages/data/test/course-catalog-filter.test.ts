import IO, {
    catalogCoursePaths
} from "#/modules/catalog/catalog-course/CatalogCourse.contract.js";
import { catalogCourseSqlWhere } from "#/modules/catalog/catalog-course/CatalogCourse.query.js";
import { catalogCourseExtendedWhere } from "#/modules/catalog/catalog-course/CatalogCourse.where.js";
import { parseStructuredQuery } from "@pomi/api-core";
import assert from "node:assert/strict";
import test from "node:test";

const parse = (filter: unknown) =>
    IO.list.request.parse({ query: { filter } }).query;

test("normalizes scalar catalog filters and preserves false, zero and literal text", () => {
    const query = parse({
        finalExam: { eq: "false" },
        workload: { laboratoryHours: { gte: "0", isNull: "false" } },
        syllabus: { contains: " computação%_ " }
    });
    assert.deepEqual(query.filter, [
        {
            path: ["finalExam"],
            operator: "eq",
            values: ["false"]
        },
        {
            path: ["workload", "laboratoryHours"],
            operator: "gte",
            values: [0]
        },
        {
            path: ["workload", "laboratoryHours"],
            operator: "isNull",
            values: ["false"]
        },
        {
            path: ["syllabus"],
            operator: "contains",
            values: ["computação%_"]
        }
    ]);
    const text = catalogCourseSqlWhere(
        query.filter!.filter((expression) => expression.operator === "contains")
    );
    assert.ok(text.values.includes("computação%_"));
    assert.ok(!text.text.includes("computação"));
    assert.deepEqual(
        catalogCourseExtendedWhere(
            query.filter!.filter(
                (expression) => expression.operator !== "contains"
            )
        ),
        [
            { finalExam: { equals: false } },
            { laboratoryHours: { gte: 0 } },
            { laboratoryHours: { not: null } }
        ]
    );
});

test("keeps predicate conditions together and excludes the matching item rather than different items", () => {
    const query = parse({
        prerequisites: {
            some: [
                { course: { courseCode: "MC102", fulfillment: "FULL" } },
                {
                    specialRequirement: {
                        type: "PROGRESSION_COEFFICIENT",
                        progressionCoefficient: { value: { gte: "50" } }
                    }
                }
            ],
            none: [{ course: { courseId: { in: ["1", "2"] } } }]
        }
    });
    const where = catalogCourseExtendedWhere(query.filter!);
    assert.equal(where.length, 3);
    assert.deepEqual(where[0], {
        prerequisites: {
            some: {
                items: {
                    some: {
                        AND: [
                            { course: { code: { equals: "MC102" } } },
                            { fulfillment: { equals: "FULL" } },
                            {
                                fulfillment: { not: null },
                                specialRequirementType: null
                            }
                        ]
                    }
                }
            }
        }
    });
    assert.ok("none" in where[2].prerequisites!);
    const path = catalogCoursePaths.list(query);
    const url = new URL(path, "https://example.test");
    assert.equal(
        url.searchParams.get(
            "filter[prerequisites][some][0][course][courseCode]"
        ),
        "MC102"
    );
    assert.deepEqual(
        url.searchParams.getAll(
            "filter[prerequisites][none][0][course][courseId][in]"
        ),
        ["1", "2"]
    );
    assert.deepEqual(
        IO.list.request.parse({
            query: parseStructuredQuery(url.search.slice(1))
        }).query,
        query
    );
});

test("rejects invalid variants, empty collections, sparse indices and invalid scalar values", () => {
    for (const latestCatalogCourse of [
        {},
        { isNull: true },
        { latestCatalogCourse: { catalogYear: 2026 } },
        { coordinator: { id: 1 } },
        { syllabus: { contains: " " } },
        { finalExam: "yes" },
        { minimumAttendancePercent: { gt: "101" } },
        { workload: { laboratoryHours: "-1" } },
        { catalogYear: { isNull: "true" } },
        { prerequisites: { some: [] } },
        { prerequisites: { some: [{}] } },
        {
            prerequisites: {
                some: [
                    {
                        course: {},
                        specialRequirement: { type: "AUTHORIZATION" }
                    }
                ]
            }
        },
        {
            prerequisites: {
                some: [
                    {
                        specialRequirement: {
                            type: "AUTHORIZATION",
                            progressionCoefficient: { value: "50" }
                        }
                    }
                ]
            }
        },
        {
            prerequisites: {
                some: [{ course: { courseCode: { ne: "MC102" } } }]
            }
        },
        {
            prerequisites: {
                some: Object.assign(new Array(2), {
                    1: { course: { courseId: "1" } }
                })
            }
        },
        {
            prerequisites: {
                some: [
                    {
                        specialRequirement: {
                            progressionCoefficient: { value: "50" }
                        }
                    }
                ]
            }
        }
    ])
        assert.equal(
            IO.list.request.safeParse({
                query: { filter: latestCatalogCourse }
            }).success,
            false,
            JSON.stringify(latestCatalogCourse)
        );
});

test("enforces total expression and predicate limits", () => {
    const course = { course: { courseCode: "MC102" } };
    assert.equal(
        IO.list.request.safeParse({
            query: {
                filter: {
                    prerequisites: {
                        some: Array(20).fill(course),
                        none: [course]
                    }
                }
            }
        }).success,
        false
    );
    assert.equal(
        IO.list.request.safeParse({
            query: {
                filter: {
                    catalogYear: { in: Array(101).fill("2025") }
                }
            }
        }).success,
        false
    );
});

test("accepts a single membership value on the wire and preserves indexed groups", () => {
    const query = parseStructuredQuery(
        "filter[prerequisites][some][0][course][courseCode][in]=MC102&filter[catalogYear][notIn]=2025"
    );
    const parsed = IO.list.request.parse({ query }).query;
    assert.deepEqual(
        parsed.filter?.find((item) => item.path.at(-1) === "courseCode")
            ?.values,
        ["MC102"]
    );
    assert.deepEqual(
        parsed.filter?.find((item) => item.path.at(-1) === "catalogYear")
            ?.values,
        [2025]
    );
    const sparse = parseStructuredQuery(
        "filter[prerequisites][some][1][course][courseCode]=MC102"
    );
    assert.equal(IO.list.request.safeParse({ query: sparse }).success, false);
});
