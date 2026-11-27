import { createDatabaseClient } from "@pomi/db";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { injectCatalogDisciplines } from "../src/services/CatalogDisciplinesInjection.js";
import { injectCatalogDisciplinesSnapshot } from "../src/services/CatalogDisciplinesSnapshotInjection.js";
import type { InjectionContext } from "../src/services/InjectionTypes.js";

const databaseUrl = process.env.POMI_CATALOG_FLEXIBLE_TEST_DATABASE_URL;

test(
    "importação flexível preserva expressões, registra créditos e completa pendências sem escrita no preview",
    { skip: !databaseUrl },
    async () => {
        assert.match(new URL(databaseUrl!).pathname, /_test$/);
        const db = createDatabaseClient(databaseUrl!);
        let injectionDatabase = db;
        const directory = await mkdtemp(join(tmpdir(), "catalog-flexible-"));
        const inputPath = join(directory, "catalog.json");
        const codes = [
            "ZY900",
            "ZY901",
            "ZY902",
            "ZY903",
            "ZY904",
            "ZY905",
            "ZY906",
            "ZY907",
            "ZY908",
            "ZY910",
            "ZY911",
            "ZY912"
        ];
        let ownsFixtures = false;
        const snapshotIds: string[] = [];
        const logger = {
            info() {},
            warn() {},
            error() {},
            debug() {},
            change() {}
        } as unknown as InjectionContext["logger"];
        const course = (
            code: string,
            credits: number | null = 4,
            prerequisites: unknown = { any: [] }
        ) => ({
            code,
            name: "Disciplina " + code,
            credits,
            prerequisites,
            coordinator: null,
            workload: { theoreticalHours: 0, practicalHours: 30, weeks: 15 },
            offeringPeriod: "ALL_PERIODS",
            evaluation: "GRADE_AND_ATTENDANCE",
            finalExam: false,
            minimumAttendancePercent: 0,
            syllabus: "Parágrafo um.\nParágrafo dois.",
            bibliography: null,
            sourceUrl: "https://example.test/" + code
        });
        const run = async (
            courses: unknown[],
            {
                dryRun = false,
                issues = [],
                year = 2398
            }: { dryRun?: boolean; issues?: unknown[]; year?: number } = {}
        ) => {
            const runId = randomUUID();
            const reportPath = join(directory, runId + ".json");
            await writeFile(
                inputPath,
                JSON.stringify({
                    data: {
                        catalogs: [
                            {
                                year,
                                sourceUrl: "https://example.test/catalogo",
                                courses
                            }
                        ]
                    },
                    issues,
                    pages: []
                })
            );
            await injectCatalogDisciplines(
                {
                    prisma: injectionDatabase,
                    inputPath,
                    runId,
                    logger,
                    auditContext: {
                        source: "injection",
                        runId,
                        injectionName: "catalog-disciplines-snapshot",
                        mode: "inject"
                    }
                },
                { flexible: true, dryRun, reportPath }
            );
            return {
                runId,
                report: JSON.parse(await readFile(reportPath, "utf8"))
            };
        };
        try {
            assert.equal(
                await db.course.count({ where: { code: { in: codes } } }),
                0
            );
            assert.equal(
                await db.catalog.count({
                    where: { year: { in: [2397, 2398, 2399, 2400] } }
                }),
                0
            );
            ownsFixtures = true;
            const current = await db.catalog.create({ data: { year: 2400 } });
            const existing = await db.course.create({
                data: { code: "ZY901", name: "Nome mais recente", credits: 8 }
            });
            await db.catalogCourse.create({
                data: {
                    catalogId: current.id,
                    courseId: existing.id,
                    name: "Nome mais recente"
                }
            });
            const blocked = course("ZY900", 4, {
                any: [
                    {
                        all: [
                            {
                                type: "course",
                                code: "ZY906",
                                fulfillment: "FULL"
                            }
                        ]
                    },
                    {
                        all: [
                            {
                                type: "course",
                                code: "ZY901",
                                fulfillment: "FULL"
                            }
                        ]
                    }
                ]
            });
            const data = [
                blocked,
                course("ZY901", 6),
                course("ZY902", null),
                course("ZY903"),
                course("ZY904", 4, {
                    any: [
                        {
                            all: [
                                {
                                    type: "course",
                                    code: "ZY901",
                                    fulfillment: "PARTIAL"
                                }
                            ]
                        }
                    ]
                }),
                { ...course("ZY905"), minimumAttendancePercent: 150 }
            ];
            const issues = [
                {
                    code: "unrecognized-content",
                    path: "disciplines.ZY903.prerequisites",
                    actual: "* 128",
                    blocksCompleteness: true
                }
            ];
            const baseline = await db.dataAuditEvent.count();
            const preview = await run(data, { dryRun: true, issues });
            assert.equal(preview.report.outcome, "preview");
            assert.equal(
                await db.course.count({ where: { code: { in: codes } } }),
                1
            );
            assert.equal(await db.catalog.count({ where: { year: 2398 } }), 0);
            assert.equal(await db.dataAuditEvent.count(), baseline);
            const first = await run(data, { issues });
            assert.ok(
                (await db.dataAuditEvent.count({
                    where: { runId: first.runId }
                })) > 0
            );
            assert.equal(first.report.creditConflicts.length, 1);
            assert.equal(first.report.creditConflicts[0].preservedCredits, 8);
            assert.equal(
                first.report.records.filter(
                    (item: { annual: string }) => item.annual === "accepted"
                ).length,
                2
            );
            assert.equal(
                await db.course.count({ where: { code: "ZY902" } }),
                0
            );
            assert.equal(
                await db.course.count({ where: { code: "ZY900" } }),
                1
            );
            assert.equal(
                await db.catalogCourse.count({
                    where: { course: { code: "ZY900" } }
                }),
                0
            );
            assert.deepEqual(
                await db.course.findUnique({
                    where: { code: "ZY901" },
                    select: { name: true, credits: true }
                }),
                { name: "Nome mais recente", credits: 8 }
            );
            const annual = await db.catalogCourse.findFirstOrThrow({
                where: { course: { code: "ZY904" } },
                include: { prerequisites: { include: { items: true } } }
            });
            assert.equal(annual.finalExam, false);
            assert.equal(annual.minimumAttendancePercent, 0);
            assert.equal(annual.syllabus, "Parágrafo um.\nParágrafo dois.");
            assert.equal(
                annual.prerequisites[0].items[0].fulfillment,
                "PARTIAL"
            );
            const count = await db.dataAuditEvent.count();
            const repeated = await run(data, { issues });
            assert.equal(repeated.report.changes.length, 0);
            assert.equal(await db.dataAuditEvent.count(), count);
            await run([course("ZY906")], { year: 2399 });
            await run([blocked]);
            const completed = await db.catalogCourse.findFirstOrThrow({
                where: { course: { code: "ZY900" } },
                include: { prerequisites: { include: { items: true } } }
            });
            assert.equal(completed.prerequisites.length, 2);
            await run([
                {
                    ...blocked,
                    prerequisites: {
                        any: [
                            {
                                all: [
                                    {
                                        type: "course",
                                        code: "ZY999",
                                        fulfillment: "FULL"
                                    }
                                ]
                            }
                        ]
                    }
                }
            ]);
            assert.equal(
                await db.catalogCoursePrerequisiteGroup.count({
                    where: { catalogCourseId: completed.id }
                }),
                2
            );
            assert.ok(
                await db.catalogCourse.count({
                    where: { course: { code: "ZY904" } }
                })
            );
            const auditBeforeFailure = await db.dataAuditEvent.count();
            injectionDatabase = db.$extends({
                query: {
                    catalogCourse: {
                        async create({ args, query }) {
                            if (args.data.name === "Falha deliberada")
                                throw new Error(
                                    "Falha deliberada de persistência"
                                );
                            return query(args);
                        }
                    }
                }
            }) as unknown as typeof db;
            await assert.rejects(
                run([
                    course("ZY908"),
                    { ...course("ZY907"), name: "Falha deliberada" }
                ]),
                /Falha inesperada/
            );
            assert.equal(
                await db.course.count({
                    where: { code: { in: ["ZY907", "ZY908"] } }
                }),
                0
            );
            assert.equal(await db.dataAuditEvent.count(), auditBeforeFailure);
            injectionDatabase = db;
            for (const [code, partial, missing] of [
                ["ZY910", true, true],
                ["ZY911", false, true],
                ["ZY912", false, false]
            ] as const) {
                const snapshotDirectory = await mkdtemp(
                    join(directory, "snapshot-")
                );
                const snapshotId = randomUUID();
                snapshotIds.push(snapshotId);
                const prerequisites = missing
                    ? {
                          any: [
                              {
                                  all: [
                                      {
                                          type: "course",
                                          code: "ZY999",
                                          fulfillment: "FULL"
                                      }
                                  ]
                              }
                          ]
                      }
                    : { any: [] };
                const { prerequisites: _prerequisites, ...definition } = course(
                    code,
                    4,
                    prerequisites
                );
                const manifest = {
                    protocol: "pomi.catalog-disciplines.snapshot",
                    version: 2,
                    snapshotId,
                    partition: { year: 2397 },
                    status: partial ? "PARTIAL" : "COMPLETE",
                    components: {} as Record<string, unknown>,
                    issues: partial
                        ? [
                              {
                                  code: "load-error",
                                  input: {
                                      url: "https://example.test/unavailable"
                                  },
                                  blocksCompleteness: true
                              }
                          ]
                        : []
                };
                for (const [name, courses] of [
                    ["catalog", [definition]],
                    ["relationships", [{ code, prerequisites }]]
                ] as const) {
                    const bytes = Buffer.from(
                        JSON.stringify({
                            data: {
                                catalogs: [
                                    {
                                        year: 2397,
                                        sourceUrl:
                                            "https://example.test/catalogo2397",
                                        courses
                                    }
                                ]
                            },
                            issues: [],
                            pages: []
                        })
                    );
                    const path = name + ".json";
                    await writeFile(join(snapshotDirectory, path), bytes);
                    manifest.components[name] = {
                        status: partial ? "FAILED" : "COMPLETE",
                        path,
                        sha256: createHash("sha256")
                            .update(bytes)
                            .digest("hex"),
                        schemaVersion: 2,
                        records: 1
                    };
                }
                await writeFile(
                    join(snapshotDirectory, "manifest.json"),
                    JSON.stringify(manifest)
                );
                const executeSnapshot = async (dryRun: boolean) => {
                    const runId = randomUUID();
                    await injectCatalogDisciplinesSnapshot(
                        {
                            prisma: db,
                            inputPath: snapshotDirectory,
                            runId,
                            logger,
                            auditContext: {
                                source: "injection",
                                runId,
                                injectionName: "catalog-disciplines-snapshot",
                                mode: "inject"
                            }
                        },
                        {
                            flexible: true,
                            dryRun,
                            reportPath: join(directory, runId + ".json")
                        }
                    );
                    return runId;
                };
                const previewRun = await executeSnapshot(true);
                assert.equal(
                    await db.dataSnapshot.findUnique({
                        where: { id: snapshotId }
                    }),
                    null
                );
                assert.equal(await db.course.count({ where: { code } }), 0);
                assert.equal(
                    await db.dataAuditEvent.count({
                        where: { runId: previewRun }
                    }),
                    0
                );
                await executeSnapshot(false);
                const persisted = await db.dataSnapshot.findUniqueOrThrow({
                    where: { id: snapshotId },
                    include: { components: true }
                });
                assert.equal(
                    persisted.status,
                    partial ? "INVALID" : missing ? "VALIDATED" : "PUBLISHED"
                );
                assert.ok(
                    persisted.components.every(
                        (component) =>
                            component.status ===
                            (partial
                                ? "FAILED"
                                : missing
                                  ? "COMPLETE"
                                  : "PERSISTED")
                    )
                );
                assert.equal(
                    await db.catalogCourse.count({
                        where: { course: { code }, catalog: { year: 2397 } }
                    }),
                    missing ? 0 : 1
                );
                assert.equal(await db.course.count({ where: { code } }), 1);
                if (partial || missing)
                    assert.equal(persisted.publishedAt, null);
            }
        } finally {
            if (ownsFixtures) {
                await db.dataSnapshot.deleteMany({
                    where: { id: { in: snapshotIds } }
                });
                await db.catalog.deleteMany({
                    where: { year: { in: [2397, 2398, 2399, 2400] } }
                });
                await db.course.deleteMany({ where: { code: { in: codes } } });
            }
            await db.$disconnect();
            await rm(directory, { recursive: true, force: true });
        }
    }
);
