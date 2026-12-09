import assert from "node:assert/strict";
import test from "node:test";
import { scheduledAcademicPeriods } from "../src/request.js";
import {
    academicStateHash,
    validateAcademicPartition
} from "../src/services/AcademicPartition.js";

const partition = () => ({
    year: 2027,
    semester: 1,
    institutes: [
        {
            code: "IC",
            name: "Instituto",
            courses: [],
            coverage: {
                discovered: [],
                collected: [],
                rejected: [],
                emptyConfirmed: true
            }
        }
    ]
});
test("oferta vazia exige confirmação e a cobertura exige todas as disciplinas", () => {
    assert.doesNotThrow(() => validateAcademicPartition(partition()));
    const missing = partition();
    missing.institutes[0].coverage.emptyConfirmed = false;
    assert.throws(() => validateAcademicPartition(missing), /Cobertura/);
    const failed = partition();
    (failed.institutes[0].coverage.rejected as string[]).push("MC102");
    assert.throws(() => validateAcademicPartition(failed), /Cobertura/);
});
test("hash canônico independe da ordem de chaves em JSONB", () => {
    assert.equal(
        academicStateHash({ a: 1, b: [{ c: 2, d: 3 }] }),
        academicStateHash({ b: [{ d: 3, c: 2 }], a: 1 })
    );
});
test("semestre automático usa São Paulo e inclui o próximo na virada do ano", () => {
    assert.deepEqual(
        scheduledAcademicPeriods(new Date("2027-01-01T01:00:00Z")),
        [
            { year: 2026, semester: 2 },
            { year: 2027, semester: 1 }
        ]
    );
    assert.deepEqual(
        scheduledAcademicPeriods(new Date("2027-07-01T04:00:00Z")),
        [
            { year: 2027, semester: 2 },
            { year: 2028, semester: 1 }
        ]
    );
});
