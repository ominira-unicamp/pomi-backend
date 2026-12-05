import assert from "node:assert/strict";
import test from "node:test";
import { academicUnitRepairPlan } from "./academic-unit-repair-plan.mjs";

test("consolida prefixos e siglas concatenadas preservando unidades históricas", () => {
    const units = [
        { id: 1, code: "IA", name: "Instituto de Artes" },
        { id: 2, code: "AC Instituto de Artes", name: "IA" },
        { id: 3, code: "IA Instituto de Artes", name: "IA" },
        { id: 4, code: "FEC", name: "FEC" }
    ];
    assert.deepEqual(
        academicUnitRepairPlan(units).map(({ from, to }) => ({ from, to })),
        [
            { from: 2, to: 1 },
            { from: 3, to: 1 }
        ]
    );
    assert.deepEqual(academicUnitRepairPlan([units[0], units[3]]), []);
});

test("recusa correspondências sem confirmação pelo nome completo", () => {
    assert.throws(
        () =>
            academicUnitRepairPlan([
                { id: 1, code: "IA", name: "Instituto de Artes" },
                { id: 2, code: "AC Outro Instituto", name: "IA" }
            ]),
        /sem correspondência/
    );
});
