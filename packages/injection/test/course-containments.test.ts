import { createDatabaseClient, installContainmentAudit } from "@pomi/db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pino from "pino";
import { createInjectionService } from "../src/registry.js";
import {
    injectionRequestPartition,
    isRequestableInjection
} from "../src/request.js";
import { runInjection } from "../src/runner.js";
import {
    injectCourseContainments,
    validateCourseContainments
} from "../src/services/CourseContainmentsInjection.js";
import type { InjectionContext } from "../src/services/InjectionTypes.js";

const member = (code: string, prerequisiteOnlyMarker = false) => ({
    code,
    prerequisiteOnlyMarker
});
const relation = (
    targetCode: string,
    groups: ReturnType<typeof member>[][]
) => ({ targetCode, groups: groups.map((members) => ({ members })) });
const payload = (
    relations = [
        relation("ZZ100", [
            [member("ZZ101"), member("ZZ102")],
            [member("ZZ103", true)]
        ])
    ]
) => ({
    data: {
        coverage: {
            expectedInitials: ["Z"],
            loadedInitials: ["Z"],
            failedInitials: [] as string[],
            complete: true
        },
        relations
    },
    issues: [] as Array<{ blocksCompleteness?: boolean }>,
    pages: []
});
const logger = Object.assign(pino({ level: "silent" }), { change() {} });

test("valida cobertura e estrutura antes de acessar o banco", () => {
    const changes: Array<(value: ReturnType<typeof payload>) => void> = [
        (v) => {
            v.data.coverage.complete = false;
        },
        (v) => {
            v.data.coverage.expectedInitials = [];
        },
        (v) => {
            v.data.coverage.loadedInitials = ["F"];
        },
        (v) => {
            v.data.coverage.loadedInitials = ["Z", "Z"];
        },
        (v) => {
            v.data.coverage.failedInitials = ["F"];
        },
        (v) => {
            v.issues = [{ blocksCompleteness: true }];
        },
        (v) => {
            v.issues = [{}];
        },
        (v) => {
            v.data.relations = [];
        },
        (v) => {
            v.data.relations[0].groups = [];
        },
        (v) => {
            v.data.relations[0].groups[0].members = [];
        },
        (v) => {
            v.data.relations[0].targetCode = "inválido";
        }
    ];
    for (const change of changes) {
        const value = payload();
        change(value);
        assert.throws(() => validateCourseContainments(value));
    }
    assert.equal(validateCourseContainments(payload()).size, 1);
});

test("normaliza e deduplica grupos sem perder restrições e rejeita conflitos", () => {
    const value = payload([
        relation("M 513", [
            [member("f139"), member("F 139")],
            [member("F139")],
            [member("F 139", true)]
        ])
    ]);
    const groups = validateCourseContainments(value).get("M513")!;
    assert.equal(groups.length, 2);
    assert.deepEqual(
        groups.map((group) => group.length),
        [1, 1]
    );
    const conflict = payload([
        relation("ZZ100", [[member("ZZ101")]]),
        relation("ZZ100", [[member("ZZ102")]])
    ]);
    assert.throws(() => validateCourseContainments(conflict), /conflitantes/);
});

test("registra serviço e rejeita todos os seletores de partição", async () => {
    assert.equal(isRequestableInjection("course-containments"), true);
    assert.deepEqual(injectionRequestPartition({}, "course-containments"), {
        parameters: {}
    });
    assert.deepEqual(
        injectionRequestPartition(
            { profile: "available" },
            "course-containments"
        ),
        { parameters: {} }
    );
    assert.throws(
        () =>
            injectionRequestPartition(
                { profile: "full" },
                "course-containments"
            ),
        /perfil/
    );
    for (const options of [
        { year: 2027 },
        { semester: 1 },
        { firstYear: 2026 },
        { lastYear: 2027 },
        { instituteCode: "IC" },
        { partitionKey: "IC" },
        { snapshotId: "x" }
    ] as const)
        assert.throws(
            () => injectionRequestPartition(options, "course-containments"),
            /seletores/
        );
    const definition = {
        name: "course-containments",
        obtain: {
            command: "node",
            args: [],
            cwd: ".",
            env: {},
            timeoutMs: 1000
        },
        input: { directory: "data", fileName: "result.json" },
        options: {},
        allowIssues: false
    };
    assert.equal(typeof createInjectionService(definition).run, "function");
    await assert.rejects(
        runInjection(
            {
                version: 1,
                rootDirectory: "/tmp",
                configDirectory: "/tmp",
                injections: [definition],
                workflows: []
            },
            definition,
            undefined,
            undefined,
            "obtain",
            { partitionKey: "invalid" }
        ),
        /seletores/
    );
});

const databaseUrl = process.env.POMI_CONTAINMENT_TEST_DATABASE_URL;
test(
    "reconcilia continências em PostgreSQL com integridade, auditoria e rollback",
    { skip: !databaseUrl },
    async (t) => {
        const prisma = createDatabaseClient(databaseUrl!, { max: 4 });
        const directory = await mkdtemp(
            join(tmpdir(), "pomi-containment-test-")
        );
        const inputPath = join(directory, "input.json");
        const snapshot = () =>
            prisma.courseContainment.findMany({
                orderBy: { id: "asc" },
                include: {
                    groups: {
                        orderBy: { id: "asc" },
                        include: { members: { orderBy: { id: "asc" } } }
                    }
                }
            });
        async function execute(
            value: ReturnType<typeof payload>,
            options = {},
            signal?: AbortSignal
        ) {
            await writeFile(inputPath, JSON.stringify(value));
            const runId = randomUUID();
            const context: InjectionContext = {
                prisma,
                inputPath,
                runId,
                auditContext: {
                    source: "injection",
                    runId,
                    injectionName: "course-containments",
                    mode: "inject"
                },
                logger,
                signal
            };
            const result = await injectCourseContainments(context, options);
            return { ...result, runId };
        }
        const courses = await prisma.course.createManyAndReturn({
            data: ["ZZ100", "ZZ101", "ZZ102", "ZZ103", "ZZ104", "F 139"].map(
                (code) => ({ code, name: "Fixture de continência", credits: 4 })
            )
        });
        try {
            await installContainmentAudit(prisma);
            await installContainmentAudit(prisma);
            await t.test(
                "instala auditoria sem duplicar triggers",
                async () => {
                    const [state] = await prisma.$queryRaw<
                        Array<{ count: number }>
                    >`SELECT COUNT(*)::int AS count FROM pg_trigger WHERE tgname = 'captureDataAuditEvent' AND tgrelid IN ('data."CourseContainment"'::regclass, 'data."CourseContainmentGroup"'::regclass, 'data."CourseContainmentMember"'::regclass)`;
                    assert.equal(state.count, 3);
                }
            );
            await t.test(
                "preview não grava e carga preserva grupos cumulativos e marcadores",
                async () => {
                    const preview = await execute(payload(), { dryRun: true });
                    assert.equal(preview.created, 1);
                    assert.equal(await prisma.courseContainment.count(), 0);
                    assert.equal(
                        await prisma.dataAuditEvent.count({
                            where: { runId: preview.runId }
                        }),
                        0
                    );
                    const loaded = await execute(payload());
                    assert.equal(loaded.created, 1);
                    assert.equal(loaded.groups, 2);
                    assert.equal(loaded.members, 3);
                    assert.equal(
                        await prisma.dataAuditEvent.count({
                            where: { runId: loaded.runId }
                        }),
                        6
                    );
                    const [stored] = await snapshot();
                    assert.deepEqual(
                        stored.groups
                            .map((group) => group.members.length)
                            .sort(),
                        [1, 2]
                    );
                    assert.equal(
                        stored.groups
                            .flatMap((group) => group.members)
                            .filter((m) => m.prerequisiteOnly).length,
                        1
                    );
                }
            );
            await t.test(
                "repetição e reordenação não alteram IDs, timestamps ou auditoria",
                async () => {
                    const before = await snapshot();
                    const repeated = payload([
                        relation("ZZ100", [
                            [member("ZZ103", true)],
                            [member("ZZ102"), member("ZZ101"), member("ZZ101")]
                        ])
                    ]);
                    const result = await execute(repeated);
                    assert.equal(result.updated, 0);
                    assert.equal(result.groupsCreated, 0);
                    assert.deepEqual(await snapshot(), before);
                    assert.equal(
                        await prisma.dataAuditEvent.count({
                            where: { runId: result.runId }
                        }),
                        0
                    );
                }
            );
            await t.test(
                "disciplina principal e membros ausentes abortam sem alteração",
                async () => {
                    const before = await snapshot();
                    await assert.rejects(
                        execute(
                            payload([relation("ZZ998", [[member("ZZ999")]])])
                        ),
                        /ZZ998, ZZ999/
                    );
                    assert.deepEqual(await snapshot(), before);
                }
            );
            await t.test(
                "unicidades, referências obrigatórias e Restrict protegem a base",
                async () => {
                    const [stored] = await snapshot();
                    const first = stored.groups[0].members[0];
                    await assert.rejects(
                        prisma.courseContainment.create({
                            data: { courseId: stored.courseId }
                        })
                    );
                    await assert.rejects(
                        prisma.courseContainmentMember.create({
                            data: {
                                groupId: first.groupId,
                                courseId: first.courseId,
                                prerequisiteOnly: first.prerequisiteOnly
                            }
                        })
                    );
                    await assert.rejects(
                        prisma.courseContainment.create({
                            data: { courseId: -1 }
                        })
                    );
                    await assert.rejects(
                        prisma.course.delete({ where: { id: stored.courseId } })
                    );
                    await assert.rejects(
                        prisma.course.delete({ where: { id: first.courseId } })
                    );
                }
            );
            await t.test(
                "falha depois de uma escrita desfaz dados e eventos",
                async () => {
                    const before = await snapshot();
                    const abort = new AbortController();
                    const instrumented = prisma.$extends({
                        query: {
                            courseContainmentGroup: {
                                async createMany({ args, query }) {
                                    const result = await query(args);
                                    abort.abort(
                                        new Error("Falha simulada após escrita")
                                    );
                                    return result;
                                }
                            }
                        }
                    });
                    await writeFile(
                        inputPath,
                        JSON.stringify(
                            payload([relation("ZZ100", [[member("ZZ104")]])])
                        )
                    );
                    const runId = randomUUID();
                    await assert.rejects(
                        injectCourseContainments({
                            prisma: instrumented as unknown as typeof prisma,
                            inputPath,
                            runId,
                            auditContext: {
                                source: "injection",
                                runId,
                                injectionName: "course-containments",
                                mode: "inject"
                            },
                            logger,
                            signal: abort.signal
                        }),
                        /Falha simulada/
                    );
                    assert.deepEqual(await snapshot(), before);
                    assert.equal(
                        await prisma.dataAuditEvent.count({ where: { runId } }),
                        0
                    );
                }
            );
            await t.test(
                "alteração preserva grupo igual, atualiza pai e remove grupos antigos",
                async () => {
                    const [before] = await snapshot();
                    const kept = before.groups.find(
                        (group) => group.members.length === 2
                    )!;
                    const result = await execute(
                        payload([
                            relation("ZZ100", [
                                [member("ZZ101"), member("ZZ102")],
                                [member("ZZ104")]
                            ])
                        ])
                    );
                    const [after] = await snapshot();
                    assert.equal(result.updated, 1);
                    assert.equal(result.groupsDeleted, 1);
                    assert.ok(after.updatedAt > before.updatedAt);
                    assert.equal(after.id, before.id);
                    assert.ok(
                        after.groups.some((group) => group.id === kept.id)
                    );
                }
            );
            await t.test(
                "cargas concorrentes serializam e não misturam conjuntos",
                async () => {
                    const value = payload([
                        relation("ZZ100", [
                            [member("ZZ104"), member("ZZ103", true)]
                        ])
                    ]);
                    await writeFile(inputPath, JSON.stringify(value));
                    const runs = await Promise.all(
                        [1, 2].map(() => {
                            const runId = randomUUID();
                            return injectCourseContainments({
                                prisma,
                                inputPath,
                                runId,
                                auditContext: {
                                    source: "injection",
                                    runId,
                                    injectionName: "course-containments",
                                    mode: "inject"
                                },
                                logger
                            });
                        })
                    );
                    assert.equal(
                        runs.reduce((sum, run) => sum + run.updated, 0),
                        1
                    );
                    const [stored] = await snapshot();
                    assert.equal(stored.groups.length, 1);
                    assert.equal(stored.groups[0].members.length, 2);
                }
            );
            await t.test(
                "reconciliação remove ausentes em cascata e resolve Física",
                async () => {
                    const result = await execute(
                        payload([relation("ZZ104", [[member("F139")]])])
                    );
                    assert.equal(result.deleted, 1);
                    const [stored] = await snapshot();
                    assert.equal(
                        stored.courseId,
                        courses.find((course) => course.code === "ZZ104")!.id
                    );
                    assert.equal(
                        stored.groups[0].members[0].courseId,
                        courses.find((course) => course.code === "F 139")!.id
                    );
                    assert.equal(
                        await prisma.courseContainmentGroup.count(),
                        1
                    );
                    assert.equal(
                        await prisma.courseContainmentMember.count(),
                        1
                    );
                }
            );
            await t.test(
                "parcial preserva escopo, exige prévia e nunca corta all",
                async () => {
                    const before = await snapshot();
                    const value = payload([
                        relation("ZZ100", [
                            [member("ZZ101"), member("ZZ999")],
                            [member("ZZ103", true)]
                        ]),
                        relation("ZZ102", [[member("ZZ999")]]),
                        relation("ZZ998", [[member("ZZ101")]])
                    ]);
                    await assert.rejects(
                        execute(value, { mode: "partial" }),
                        /expectedPlanHash/
                    );
                    const preview = await execute(value, {
                        mode: "partial",
                        dryRun: true
                    });
                    assert.deepEqual(await snapshot(), before);
                    assert.equal(
                        await prisma.dataAuditEvent.count({
                            where: { runId: preview.runId }
                        }),
                        0
                    );
                    assert.equal(preview.partialRelations, 1);
                    assert.equal(preview.pending.length, 3);
                    assert.equal(preview.groups, 1);
                    assert.equal(preview.preservedRelations, 1);
                    await assert.rejects(
                        execute(value, {
                            mode: "partial",
                            expectedPlanHash: "0".repeat(64)
                        }),
                        /mudou/
                    );
                    const applied = await execute(value, {
                        mode: "partial",
                        expectedPlanHash: preview.planHash
                    });
                    assert.equal(applied.deleted, 0);
                    const stored = await snapshot();
                    assert.deepEqual(
                        stored.find((r) => r.courseId === before[0].courseId),
                        before[0]
                    );
                    const added = stored.find(
                        (r) =>
                            r.courseId ===
                            courses.find((c) => c.code === "ZZ100")!.id
                    )!;
                    assert.equal(added.groups.length, 1);
                    assert.equal(added.groups[0].members.length, 1);
                    assert.equal(
                        added.groups[0].members[0].prerequisiteOnly,
                        true
                    );
                    const again = await execute(value, {
                        mode: "partial",
                        dryRun: true
                    });
                    const replay = await execute(value, {
                        mode: "partial",
                        expectedPlanHash: again.planHash
                    });
                    assert.equal(
                        replay.created +
                            replay.updated +
                            replay.deleted +
                            replay.groupsCreated +
                            replay.groupsDeleted,
                        0
                    );
                    assert.deepEqual(await snapshot(), stored);
                    assert.equal(
                        await prisma.dataAuditEvent.count({
                            where: { runId: replay.runId }
                        }),
                        0
                    );
                    courses.push(
                        await prisma.course.create({
                            data: {
                                code: "ZZ999",
                                name: "Disciplina recuperada",
                                credits: 4
                            }
                        })
                    );
                    const next = await execute(value, {
                        mode: "partial",
                        dryRun: true
                    });
                    assert.equal(next.completeRelations, 2);
                    assert.equal(next.groupsCreated, 2);
                    await execute(value, {
                        mode: "partial",
                        expectedPlanHash: next.planHash
                    });
                    assert.equal(
                        (await snapshot()).find((r) => r.id === added.id)!
                            .groups.length,
                        2
                    );
                }
            );
        } finally {
            await prisma.courseContainment.deleteMany({
                where: { courseId: { in: courses.map((course) => course.id) } }
            });
            await prisma.course.deleteMany({
                where: { id: { in: courses.map((course) => course.id) } }
            });
            await prisma.$disconnect();
            await rm(directory, { recursive: true, force: true });
        }
    }
);
