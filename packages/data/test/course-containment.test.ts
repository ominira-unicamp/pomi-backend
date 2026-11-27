import IO from "#/modules/academic/course/Course.contract.js";
import courseEntity from "#/modules/academic/course/Course.entity.js";
import assert from "node:assert/strict";
import test from "node:test";

const base = {
    id: 10,
    code: "MC102",
    name: "Algoritmos",
    credits: 6,
    unitId: null,
    unit: null,
    catalogCourses: []
};

test("Course expõe alternativas cumulativas e marcadores sem relações de persistência", () => {
    const built = courseEntity.build({
        ...base,
        containment: {
            groups: [
                { members: [{ courseId: 103, prerequisiteOnly: true }] },
                {
                    members: [
                        { courseId: 102, prerequisiteOnly: false },
                        { courseId: 101, prerequisiteOnly: false }
                    ]
                }
            ]
        }
    });
    assert.deepEqual(built.containedIn, [
        {
            all: [
                { courseId: 101, prerequisiteOnly: false },
                { courseId: 102, prerequisiteOnly: false }
            ]
        },
        { all: [{ courseId: 103, prerequisiteOnly: true }] }
    ]);
    assert.equal("containment" in built, false);
    assert.ok(IO.schema.safeParse(built).success);
    const reordered = courseEntity.build({
        ...base,
        containment: {
            groups: [
                {
                    members: [
                        { courseId: 101, prerequisiteOnly: false },
                        { courseId: 102, prerequisiteOnly: false }
                    ]
                },
                { members: [{ courseId: 103, prerequisiteOnly: true }] }
            ]
        }
    });
    assert.deepEqual(reordered, built);
});

test("Course exige containedIn e representa ausência com array vazio", () => {
    const built = courseEntity.build({ ...base, containment: null });
    assert.deepEqual(built.containedIn, []);
    const { containedIn: _containedIn, ...missing } = built;
    assert.equal(IO.schema.safeParse(missing).success, false);
    for (const containedIn of [
        null,
        [{}],
        [{ all: [] }],
        [{ all: [{ courseId: 1 }] }]
    ])
        assert.equal(
            IO.schema.safeParse({ ...built, containedIn }).success,
            false
        );
});
