import assert from "node:assert/strict";
import test from "node:test";
import {
    classifyFlexibleCatalogSources,
    type Catalog
} from "../src/services/CatalogDisciplinesInjection.js";

const catalog = (credits: number | null = 4): Catalog => ({
    year: 1998,
    sourceUrl: "https://example.test/catalogo1998",
    courses: [
        {
            code: "MC101",
            name: "Algoritmos",
            credits,
            coordinator: null,
            workload: {},
            offeringPeriod: null,
            evaluation: null,
            finalExam: false,
            minimumAttendancePercent: 0,
            syllabus: "Primeiro parágrafo.\nSegundo parágrafo.",
            bibliography: null,
            prerequisites: { any: [] },
            sourceUrl: "https://example.test/ementas/mc"
        }
    ]
});

test("separa créditos ausentes de pré-requisitos desconhecidos", () => {
    const missing = classifyFlexibleCatalogSources([catalog(null)], []);
    assert.equal(missing[0].validMetadata, false);
    const value = {
        code: "unrecognized-content",
        path: "disciplines.MC101.prerequisites",
        blocksCompleteness: true,
        actual: "* 128"
    };
    const pending = classifyFlexibleCatalogSources([catalog()], [value]);
    assert.equal(pending[0].validMetadata, true);
    assert.deepEqual(pending[0].reasons, [value]);
});

test("indisponibilidade de outra página não elimina definições verificadas", () => {
    const rows = classifyFlexibleCatalogSources(
        [catalog()],
        [
            {
                code: "load-error",
                input: { url: "https://example.test/ementas/ii" },
                blocksCompleteness: true
            }
        ]
    );
    assert.equal(rows[0].validMetadata, true);
    assert.deepEqual(rows[0].reasons, []);
    const unavailable = classifyFlexibleCatalogSources(
        [catalog()],
        [
            {
                code: "load-error",
                input: { url: "https://example.test/ementas/mc" },
                blocksCompleteness: true
            }
        ]
    );
    assert.equal(unavailable[0].validMetadata, false);
});

test("mantém avisos aceitos e bloqueia falhas sem escopo seguro", () => {
    assert.deepEqual(
        classifyFlexibleCatalogSources(
            [catalog()],
            [
                {
                    code: "invalid-value",
                    path: "disciplines.MC101.workload.weeks",
                    blocksCompleteness: false
                }
            ]
        )[0].reasons,
        []
    );
    assert.throws(
        () =>
            classifyFlexibleCatalogSources(
                [catalog()],
                [
                    {
                        code: "unrecognized-content",
                        path: "disciplines",
                        blocksCompleteness: true
                    }
                ]
            ),
        /escopo seguro/
    );
    const duplicated = catalog();
    duplicated.courses.push(duplicated.courses[0]);
    assert.throws(
        () => classifyFlexibleCatalogSources([duplicated], []),
        /duplicada/
    );
});

test("campo anual inválido preserva possibilidade de cadastro global sem aprovar o vínculo anual", () => {
    const data = catalog();
    data.courses[0].minimumAttendancePercent = 150;
    const [item] = classifyFlexibleCatalogSources([data], []);
    assert.equal(item.validMetadata, true);
    assert.ok(item.reasons.length > 0);
    data.courses[0].minimumAttendancePercent = 0;
    data.courses[0].workload = { practicalHours: -2 };
    assert.ok(classifyFlexibleCatalogSources([data], [])[0].reasons.length > 0);
});

test("ausência de declaração de pré-requisitos não equivale a expressão vazia", () => {
    const data = catalog();
    delete data.courses[0].prerequisites;
    assert.equal(
        classifyFlexibleCatalogSources([data], [])[0].declaredPrerequisites,
        undefined
    );
});

test("classifica zero créditos como metadado válido", () => {
    const rows = classifyFlexibleCatalogSources([catalog(0)], []);
    assert.equal(rows[0].validMetadata, true);
});
