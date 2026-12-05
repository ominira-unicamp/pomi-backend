import {
    guideInputSchema,
    guidePatchSchema
} from "#/modules/planning/period-plan/PeriodPlan.contract.js";
import presenter from "#/modules/planning/period-plan/PeriodPlan.presenter.js";
import { createPeriodPlanService } from "#/modules/planning/period-plan/PeriodPlan.service.js";
import assert from "node:assert/strict";
import test from "node:test";

const program = {
    catalogProgramId: 4,
    catalogProgramVariantId: 5,
    languageId: null,
    suggestionId: 6
};
const row = {
    createdAt: new Date(),
    updatedAt: new Date(),
    id: 1,
    userId: 7,
    guideMode: "CUSTOM_CURRICULUM",
    customCurriculum: { id: 3 },
    curriculumSuggestion: { id: 6 },
    catalogProgram: { id: 4 },
    catalogProgramVariant: { id: 5 },
    language: null,
    manualCourses: [{ courseId: 8 }],
    classes: [],
    studyPeriodId: 2,
    studyPeriod: { id: 2, year: 2026, yearPeriod: "FIRST_SEMESTER" },
    user: { id: 7 }
};

function fixture(overrides: Record<string, unknown> = {}, existing = row) {
    let data: Record<string, unknown> | undefined;
    const service = createPeriodPlanService({
        prisma: {
            periodPlanning: {
                findUnique: async () => existing,
                update: async (input: { data: Record<string, unknown> }) => {
                    data = input.data;
                    return existing;
                },
                create: async (input: { data: Record<string, unknown> }) => {
                    data = input.data;
                    return existing;
                }
            },
            studyPeriod: { findUnique: async () => existing.studyPeriod },
            curriculum: { findFirst: async () => ({ id: 3 }) },
            curriculumSuggestion: {
                findUnique: async () => ({ catalogProgramVariantId: 5 })
            },
            catalogProgram: { findUnique: async () => ({ id: 4 }) },
            catalogProgramVariant: { findFirst: async () => ({ id: 5 }) },
            catalogLanguage: { findFirst: async () => ({ languageId: 9 }) },
            course: { findMany: async () => [{ id: 8 }] },
            ...overrides
        } as never
    });
    return { service, data: () => data };
}

for (const mode of ["NONE", "PROGRAM", "CUSTOM_CURRICULUM"] as const) {
    test(`guide preserves both configurations in ${mode}`, () => {
        const guide = {
            mode,
            customCurriculumId: 3,
            program,
            manualCourseIds: [8]
        };
        assert.deepEqual(guideInputSchema.parse(guide), guide);
        assert.deepEqual(
            presenter.build({ ...row, guideMode: mode } as never).guide,
            guide
        );
    });
    test(`creation allows empty configuration in ${mode}`, async () => {
        const f = fixture();
        const result = await f.service.create(7, {
            studyPeriodId: 2,
            classes: new Set(),
            guide: guideInputSchema.parse({ mode })
        });
        assert.equal(result.isOk(), true);
        assert.equal(f.data()?.guideMode, mode);
        assert.equal(f.data()?.customCurriculum, undefined);
        assert.equal(f.data()?.catalogProgram, undefined);
    });
}

test("mode-only patch preserves all relations and manual courses", async () => {
    const f = fixture();
    assert.equal(
        (await f.service.patch(7, 1, { guide: { mode: "PROGRAM" } })).isOk(),
        true
    );
    for (const key of [
        "customCurriculum",
        "curriculumSuggestion",
        "catalogProgram",
        "catalogProgramVariant",
        "language",
        "manualCourses"
    ])
        assert.equal(f.data()?.[key], undefined);
});
test("explicit null removes only its configuration", async () => {
    const f = fixture();
    assert.equal(
        (
            await f.service.patch(7, 1, { guide: { customCurriculumId: null } })
        ).isOk(),
        true
    );
    assert.deepEqual(f.data()?.customCurriculum, { disconnect: true });
    assert.equal(f.data()?.catalogProgram, undefined);
    assert.equal(
        (await f.service.patch(7, 1, { guide: { program: null } })).isOk(),
        true
    );
    for (const key of [
        "catalogProgram",
        "catalogProgramVariant",
        "curriculumSuggestion",
        "language"
    ])
        assert.deepEqual(f.data()?.[key], { disconnect: true });
    assert.equal(f.data()?.customCurriculum, undefined);
});
test("manual courses replace and deduplicate without changing configuration", async () => {
    const f = fixture();
    assert.equal(
        (
            await f.service.patch(7, 1, { guide: { manualCourseIds: [8, 8] } })
        ).isOk(),
        true
    );
    assert.deepEqual(f.data()?.manualCourses, {
        deleteMany: {},
        create: [{ course: { connect: { id: 8 } } }]
    });
    assert.equal(
        (
            await f.service.patch(7, 1, { guide: { manualCourseIds: [] } })
        ).isOk(),
        true
    );
    assert.deepEqual(f.data()?.manualCourses, { deleteMany: {}, create: [] });
});
test("program replacement accepts null suggestion without selecting another", async () => {
    const f = fixture();
    assert.equal(
        (
            await f.service.patch(7, 1, {
                guide: { program: { ...program, suggestionId: null } }
            })
        ).isOk(),
        true
    );
    assert.deepEqual(f.data()?.curriculumSuggestion, { disconnect: true });
    assert.equal(f.data()?.customCurriculum, undefined);
});
test("program input requires a complete object and rejects old guide", () => {
    assert.equal(
        guidePatchSchema.safeParse({ program: { catalogProgramId: 4 } })
            .success,
        false
    );
    assert.equal(
        guideInputSchema.safeParse({ mode: "CURRICULUM" }).success,
        false
    );
    assert.equal(
        guideInputSchema.safeParse({
            mode: "PROGRAM",
            curriculum: { source: "SAVED", saved: { curriculumId: 3 } }
        }).success,
        false
    );
});
for (const [label, overrides] of [
    [
        "another owner's curriculum",
        { curriculum: { findFirst: async () => null } }
    ],
    ["missing program", { catalogProgram: { findUnique: async () => null } }],
    [
        "incompatible variant",
        { catalogProgramVariant: { findFirst: async () => null } }
    ],
    [
        "suggestion of another variant",
        {
            curriculumSuggestion: {
                findUnique: async () => ({ catalogProgramVariantId: 99 })
            }
        }
    ],
    [
        "missing suggestion",
        { curriculumSuggestion: { findUnique: async () => null } }
    ]
] as const) {
    test(`patch rejects ${label} in the combined state`, async () => {
        const f = fixture(overrides);
        assert.equal(
            (await f.service.patch(7, 1, { guide: { mode: "NONE" } })).isErr(),
            true
        );
        assert.equal(f.data(), undefined);
    });
}
test("patch rejects unavailable language", async () => {
    const f = fixture({ catalogLanguage: { findFirst: async () => null } });
    assert.equal(
        (
            await f.service.patch(7, 1, {
                guide: { program: { ...program, languageId: 9 } }
            })
        ).isErr(),
        true
    );
    assert.equal(f.data(), undefined);
});
