import {
    CatalogCoursePrerequisiteFulfillment,
    CatalogCourseSpecialRequirementType,
    CourseEvaluationMode,
    CourseOfferingPeriod,
    Prisma
} from "@pomi/db";
import { readFile, writeFile } from "node:fs/promises";
import {
    withAuditTransaction,
    type InjectionAuditContext
} from "../audit-context.js";
import {
    assertCatalogPreview,
    catalogInputSha256,
    lockCatalogState
} from "./CatalogReinjectionGuard.js";
import type { InjectionContext } from "./InjectionTypes.js";
import { legacyCourseCode, normalizeCourseCode } from "./course-code.js";
import { unwrapScrapeData } from "./scrape-input.js";

export type CatalogDisciplinesInjectionOptions = {
    transactionTimeout?: number;
    transactionMaxWait?: number;
    phase?: "catalog" | "relationships" | "all";
    strict?: boolean;
    reconcileMissingCatalogCourses?: boolean;
    relationshipsInputPath?: string;
    dryRun?: boolean;
    flexible?: boolean;
    reportPath?: string;
    expectedPreviewPath?: string;
    onReport?: (report: FlexibleCatalogReport) => void;
    additionalSourceIssues?: unknown[];
};

class CatalogDisciplinesDryRunRollback extends Error {}

type Discipline = {
    code: string;
    name: string;
    coordinator: string | { code: string | null; name: string } | null;
    workload: Record<string, number | null>;
    credits: number | null;
    offeringPeriod: string | null;
    evaluation: string | null;
    finalExam: boolean | null;
    minimumAttendancePercent: number | null;
    prerequisites: {
        any: Array<{
            all: Array<
                | string
                | { code: string; kind: "FULL" | "PARTIAL" | "SPECIAL" }
                | {
                      type: "course";
                      code: string;
                      fulfillment: "FULL" | "PARTIAL";
                  }
                | { type: "authorization" }
                | { type: "progression-coefficient"; minimum: number }
            >;
        }>;
    };
    syllabus: string | null;
    bibliography: string | null;
    sourceUrl?: string;
};

type CatalogCourse = Omit<Discipline, "prerequisites"> & {
    prerequisites?: Discipline["prerequisites"];
};
export type Catalog = {
    year: number;
    sourceUrl: string;
    courses: CatalogCourse[];
};
type ScrapeInput = { catalogs: Catalog[] };
type ScrapeEnvelope = { data: ScrapeInput; issues?: unknown[] };
type CatalogCourseSource = {
    catalog: Catalog;
    discipline: Discipline;
    code: string;
};
type ExistingCourse = {
    id: number;
    code: string;
    name: string;
    credits: number;
    unitId: number | null;
};

type PrerequisiteItem =
    | {
          courseId: number | null;
          fulfillment: CatalogCoursePrerequisiteFulfillment;
      }
    | {
          specialRequirementType: CatalogCourseSpecialRequirementType;
          specialRequirementValue: number;
      };

const offeringPeriods: Record<string, CourseOfferingPeriod> = {
    "ODD_PERIODS": "ODD_PERIODS" as CourseOfferingPeriod,
    "EVEN_PERIODS": "EVEN_PERIODS" as CourseOfferingPeriod,
    "ALL_PERIODS": "ALL_PERIODS",
    "UNIT_DISCRETION": "UNIT_DISCRETION",
    "todos os periodos": "ALL_PERIODS",
    "1º periodo - periodos impares": "ODD_PERIODS" as CourseOfferingPeriod,
    "1o periodo - periodos impares": "ODD_PERIODS" as CourseOfferingPeriod,
    "2º periodo - periodos pares": "EVEN_PERIODS" as CourseOfferingPeriod,
    "2o periodo - periodos pares": "EVEN_PERIODS" as CourseOfferingPeriod,
    "a criterio da unidade de ensino": "UNIT_DISCRETION"
};

const evaluations: Record<string, CourseEvaluationMode> = {
    "GRADE_AND_ATTENDANCE": "GRADE_AND_ATTENDANCE",
    "ATTENDANCE": "ATTENDANCE",
    "CONCEPT": "CONCEPT",
    "nota e frequencia": "GRADE_AND_ATTENDANCE",
    "conceito": "CONCEPT",
    "frequencia": "ATTENDANCE"
};

function normalizeName(value: string) {
    return value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
}

function period(value: string | null) {
    if (!value) return null;
    return (
        offeringPeriods[value] ??
        offeringPeriods[
            value
                .normalize("NFD")
                .replace(/[\u0300-\u036f]/g, "")
                .toLowerCase()
                .trim()
        ] ??
        null
    );
}

function evaluation(value: string | null) {
    if (!value) return null;
    return (
        evaluations[value] ??
        evaluations[
            value
                .normalize("NFD")
                .replace(/[\u0300-\u036f]/g, "")
                .toLowerCase()
                .trim()
        ] ??
        null
    );
}

function issue(message: string, details: Record<string, unknown> = {}) {
    return { message, ...details };
}

export function shouldUpdateGlobalCourseName(
    latestCatalogYear: number | null,
    incomingCatalogYear: number
) {
    return (
        latestCatalogYear === null || incomingCatalogYear >= latestCatalogYear
    );
}

export function courseCreditsDiffer(existing: number, incoming: number) {
    return existing !== incoming;
}

function rawPrerequisiteCode(
    item:
        | string
        | { code: string; kind: "FULL" | "PARTIAL" | "SPECIAL" }
        | { type: "course"; code: string; fulfillment: "FULL" | "PARTIAL" }
        | { type: "authorization" }
        | { type: "progression-coefficient"; minimum: number }
) {
    if (typeof item === "string") return item;
    return "code" in item ? item.code : null;
}

function isIgnoredSourceIssue(value: unknown) {
    if (!value || typeof value !== "object") return false;
    const candidate = value as Record<string, unknown>;
    if (candidate.blocksCompleteness === false) return true;
    const invalidAttendance =
        candidate.code === "invalid-format" &&
        candidate.adapter === "catalogo-disciplinas-prefixo" &&
        typeof candidate.path === "string" &&
        candidate.path.endsWith(".minimumAttendancePercent") &&
        candidate.actual === "$disc.perMinFreq%";
    return invalidAttendance;
}

export async function injectCatalogDisciplines(
    { prisma, inputPath, logger, auditContext }: InjectionContext,
    {
        transactionTimeout = 1_800_000,
        transactionMaxWait = 60_000,
        phase = "all",
        strict = false,
        reconcileMissingCatalogCourses = false,
        relationshipsInputPath,
        dryRun = false,
        flexible = false,
        reportPath,
        expectedPreviewPath,
        onReport,
        additionalSourceIssues = []
    }: CatalogDisciplinesInjectionOptions = {}
) {
    if (!Number.isInteger(transactionTimeout) || transactionTimeout < 1)
        throw new Error("transactionTimeout deve ser um inteiro positivo");
    if (!Number.isInteger(transactionMaxWait) || transactionMaxWait < 1)
        throw new Error("transactionMaxWait deve ser um inteiro positivo");

    const raw = JSON.parse(await readFile(inputPath, "utf8")) as
        | ScrapeEnvelope
        | ScrapeInput;
    let input = unwrapScrapeData(raw) as ScrapeInput;
    if (relationshipsInputPath) {
        const relationshipsRaw = JSON.parse(
            await readFile(relationshipsInputPath, "utf8")
        ) as ScrapeEnvelope | ScrapeInput;
        input = mergeCatalogDisciplineRelationships(
            input,
            unwrapScrapeData(relationshipsRaw) as ScrapeInput
        );
    }
    const catalogs = catalogsForPhase(input);
    if (catalogs.length === 0)
        throw new Error("Nenhum catálogo encontrado no arquivo de entrada");

    const scrapeIssues = [
        ...("issues" in raw && Array.isArray(raw.issues) ? raw.issues : []),
        ...additionalSourceIssues
    ];
    if (flexible) {
        if (phase !== "all") throw new Error("Modo flexível exige fase all");
        const report = await injectFlexibleCatalogDisciplines(
            {
                prisma,
                inputPath,
                logger,
                auditContext,
                runId: auditContext.runId
            },
            catalogs,
            scrapeIssues,
            {
                transactionTimeout,
                transactionMaxWait,
                dryRun,
                reportPath,
                expectedPreviewPath,
                reconcileMissingCatalogCourses
            }
        );
        onReport?.(report);
        return;
    }
    const ignoredSourceIssues = scrapeIssues.filter(isIgnoredSourceIssue);
    if (ignoredSourceIssues.length > 0)
        logger.warn(
            { count: ignoredSourceIssues.length },
            "Issues conhecidas da fonte de dados serão ignoradas"
        );
    const errors: unknown[] = [];
    for (const scrapeIssue of scrapeIssues) {
        if (isIgnoredSourceIssue(scrapeIssue)) continue;
        errors.push(scrapeIssue);
        logger.warn({ issue: scrapeIssue }, "Issue recebida do scrapper");
    }
    const changes = [] as Parameters<InjectionContext["logger"]["change"]>[0][];
    if (!["catalog", "relationships", "all"].includes(phase))
        throw new Error(`Fase de injection inválida: ${phase}`);
    const baseContext: PhaseContext = {
        prisma,
        catalogs,
        logger,
        changes,
        errors,
        auditContext,
        transactionTimeout,
        transactionMaxWait,
        reconcileMissingCatalogCourses
    };
    const result: Record<string, unknown> = {};
    const runPhases = async (context: PhaseContext) => {
        if (phase === "catalog" || phase === "all")
            result.catalog = await injectCatalogPhase(context);
        if (phase === "relationships" || phase === "all")
            result.relationships = await injectRelationshipsPhase(context);
        if (strict && errors.length > 0)
            throw new Error(`Injeção concluída com ${errors.length} issue(s)`);
    };
    if (strict && phase === "all")
        try {
            await withAuditTransaction(
                prisma,
                auditContext,
                async (transaction) => {
                    await runPhases({ ...baseContext, transaction });
                    if (dryRun)
                        throw new CatalogDisciplinesDryRunRollback(
                            "Dry-run concluído"
                        );
                },
                { timeout: transactionTimeout, maxWait: transactionMaxWait }
            );
        } catch (error) {
            if (!(error instanceof CatalogDisciplinesDryRunRollback))
                throw error;
        }
    else await runPhases(baseContext);
    for (const change of changes) logger.change(change);
    logger.info(
        { phase, result, issues: errors.length },
        "Injeção de disciplinas concluída"
    );
    if (errors.length > 0) {
        logger.error(
            { phase, issues: errors.length, examples: errors.slice(0, 10) },
            "Injeção de disciplinas encontrou issues bloqueantes"
        );
        throw new Error(`Injeção concluída com ${errors.length} issue(s)`);
    }
}

function mergeCatalogDisciplineRelationships(
    catalogInput: ScrapeInput,
    relationshipInput: ScrapeInput
): ScrapeInput {
    const relationships = new Map(
        relationshipInput.catalogs.flatMap((catalog) =>
            catalog.courses.map((course) => [
                `${catalog.year}:${normalizeCourseCode(course.code)}`,
                course.prerequisites
            ])
        )
    );
    return {
        catalogs: catalogInput.catalogs.map((catalog) => ({
            ...catalog,
            courses: catalog.courses.map((course) => {
                const key = `${catalog.year}:${normalizeCourseCode(course.code)}`;
                const prerequisites = relationships.get(key);
                if (!relationships.has(key))
                    throw new Error(`Relações ausentes para ${key}`);
                return { ...course, prerequisites };
            })
        }))
    };
}

type PhaseContext = {
    prisma: InjectionContext["prisma"];
    auditContext: InjectionAuditContext;
    catalogs: Catalog[];
    logger: InjectionContext["logger"];
    changes: Parameters<InjectionContext["logger"]["change"]>[0][];
    errors: unknown[];
    transactionTimeout: number;
    transactionMaxWait: number;
    reconcileMissingCatalogCourses: boolean;
    transaction?: Prisma.TransactionClient;
    coursesOnly?: boolean;
};

function phaseDatabase(context: PhaseContext) {
    return context.transaction ?? context.prisma;
}

async function phaseTransaction<T>(
    context: PhaseContext,
    operation: (transaction: Prisma.TransactionClient) => Promise<T>
) {
    if (context.transaction) return operation(context.transaction);
    return withAuditTransaction(
        context.prisma,
        context.auditContext,
        operation,
        {
            timeout: context.transactionTimeout,
            maxWait: context.transactionMaxWait
        }
    );
}

function sourcesOf(catalogs: Catalog[]): CatalogCourseSource[] {
    return catalogs.flatMap((catalog) =>
        catalog.courses.map((course) => ({
            catalog,
            discipline: {
                ...course,
                prerequisites: course.prerequisites ?? { any: [] }
            },
            code: normalizeCourseCode(course.code)
        }))
    );
}

function catalogsForPhase(input: unknown): Catalog[] {
    const catalogs = (input as { catalogs?: unknown })?.catalogs;
    if (!Array.isArray(catalogs)) return [];
    return catalogs.flatMap((candidate): Catalog[] => {
        if (!candidate || typeof candidate !== "object") return [];
        const catalog = candidate as Catalog;
        if (
            !Number.isInteger(catalog.year) ||
            typeof catalog.sourceUrl !== "string"
        )
            return [];
        if (!Array.isArray(catalog.courses)) return [];
        return [catalog];
    });
}

async function setTransactionLimits(
    tx: Prisma.TransactionClient,
    timeout: number
) {
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '60000ms'");
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${timeout}ms'`);
}

async function ensureCatalogs(context: PhaseContext) {
    const years = [...new Set(context.catalogs.map(({ year }) => year))];
    await phaseTransaction(context, async (tx) => {
        await setTransactionLimits(tx, context.transactionTimeout);
        for (const year of years)
            await tx.catalog.upsert({
                where: { year },
                create: { year },
                update: {}
            });
    });
}

async function injectCatalogPhase(context: PhaseContext) {
    await ensureCatalogs(context);
    const database = phaseDatabase(context);
    const sources = sourcesOf(context.catalogs);
    const years = [...new Set(context.catalogs.map(({ year }) => year))];
    const prerequisiteCodes = sources.flatMap(({ discipline }) =>
        (discipline.prerequisites?.any ?? []).flatMap(({ all }) =>
            all.flatMap((item) => {
                const code = rawPrerequisiteCode(item);
                return code
                    ? [normalizeCourseCode(code.replace(/^\s*\*/, ""))]
                    : [];
            })
        )
    );
    const codes = [
        ...new Set(
            sources
                .map(({ code }) => code)
                .concat(prerequisiteCodes)
                .filter(Boolean)
        )
    ];
    const courseCodes = [
        ...new Set(codes.flatMap((code) => [code, legacyCourseCode(code)]))
    ];
    const [catalogRows, courseRows, coordinatorRows] = await Promise.all([
        database.catalog.findMany({ where: { year: { in: years } } }),
        database.course.findMany({
            where: { code: { in: courseCodes } },
            select: {
                id: true,
                code: true,
                name: true,
                credits: true,
                unitId: true
            }
        }),
        database.coordinator.findMany({
            select: { id: true, name: true }
        })
    ]);
    const catalogIds = new Map(catalogRows.map((row) => [row.year, row.id]));
    const courseByCode = new Map<string, ExistingCourse>();
    for (const row of courseRows) {
        const code = normalizeCourseCode(row.code);
        const existing = courseByCode.get(code);
        if (!existing || row.code === code) courseByCode.set(code, row);
    }
    const latestCatalogYears = new Map<number, number>();
    if (courseRows.length > 0)
        for (const row of await database.catalogCourse.findMany({
            where: { courseId: { in: courseRows.map(({ id }) => id) } },
            select: { courseId: true, catalog: { select: { year: true } } }
        }))
            latestCatalogYears.set(
                row.courseId,
                Math.max(
                    latestCatalogYears.get(row.courseId) ?? 0,
                    row.catalog.year
                )
            );
    const coordinatorByName = new Map(
        coordinatorRows.map((row) => [normalizeName(row.name), row])
    );
    const catalogCourseRows = await database.catalogCourse.findMany({
        where: {
            catalogId: { in: [...catalogIds.values()] }
        },
        select: {
            id: true,
            catalogId: true,
            courseId: true,
            name: true,
            credits: true,
            coordinatorId: true,
            theoreticalHours: true,
            practicalHours: true,
            laboratoryHours: true,
            guidedActivityHours: true,
            distanceHours: true,
            guidedExtensionHours: true,
            practicalExtensionHours: true,
            weeks: true,
            weeklyClassHours: true,
            classroomHours: true,
            offeringPeriod: true,
            evaluation: true,
            finalExam: true,
            minimumAttendancePercent: true,
            syllabus: true,
            bibliography: true,
            sourceUrl: true
        }
    });
    const catalogCourseByKey = new Map(
        catalogCourseRows.map((row) => [
            `${row.catalogId}:${row.courseId}`,
            row
        ])
    );
    let imported = 0;
    let skipped = 0;
    let disciplines = 0;
    let savepointCounter = 0;
    const expectedCatalogCourseKeys = new Set<string>();
    const total = sources.length;
    context.logger.info(
        { phase: "catalog", total },
        "Iniciando fase de catálogo"
    );
    const result = await phaseTransaction(context, async (tx) => {
        await setTransactionLimits(tx, context.transactionTimeout);
        for (const source of sources) {
            disciplines += 1;
            if (disciplines === 1 || disciplines % 100 === 0)
                context.logger.info(
                    {
                        progressPercent: total
                            ? Number(((disciplines / total) * 100).toFixed(1))
                            : 100
                    },
                    "Progresso da persistência"
                );
            const catalogId = catalogIds.get(source.catalog.year);
            const savepoint = `catalog_phase_${savepointCounter++}`;
            const changeStart = context.changes.length;
            try {
                await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`);
                if (
                    !catalogId ||
                    !source.code ||
                    !source.discipline.name.trim()
                )
                    throw issue("Disciplina sem código, nome ou catálogo", {
                        code: source.code
                    });
                if (
                    !Number.isInteger(source.discipline.credits) ||
                    (source.discipline.credits as number) < 0 ||
                    (source.discipline.credits as number) > 2147483647
                )
                    throw issue("Disciplina sem créditos", {
                        code: source.code
                    });
                const existingCourse = courseByCode.get(source.code);
                if (
                    existingCourse &&
                    courseCreditsDiffer(
                        existingCourse.credits,
                        source.discipline.credits as number
                    )
                )
                    context.logger.warn(
                        {
                            catalogYear: source.catalog.year,
                            code: source.code,
                            preservedCredits: existingCourse.credits,
                            historicalCredits: source.discipline.credits
                        },
                        "Créditos históricos divergem; valor global preservado"
                    );
                const updateGlobalName =
                    !existingCourse ||
                    (!context.coursesOnly &&
                        shouldUpdateGlobalCourseName(
                            latestCatalogYears.get(existingCourse.id) ?? null,
                            source.catalog.year
                        ));
                const courseData = {
                    name: updateGlobalName
                        ? source.discipline.name.trim()
                        : existingCourse!.name,
                    credits:
                        existingCourse?.credits ??
                        (source.discipline.credits as number),
                    ...(existingCourse?.unitId != null
                        ? { unitId: existingCourse.unitId }
                        : {})
                };
                const courseChanged =
                    !existingCourse ||
                    existingCourse.code !== source.code ||
                    existingCourse.name !== courseData.name;
                const course = existingCourse
                    ? courseChanged
                        ? await tx.course.update({
                              where: { id: existingCourse.id },
                              data: {
                                  code: source.code,
                                  name: courseData.name,
                                  ...(existingCourse.unitId != null
                                      ? { unitId: existingCourse.unitId }
                                      : {})
                              }
                          })
                        : existingCourse
                    : await tx.course.create({
                          data: { code: source.code, ...courseData }
                      });
                courseByCode.set(source.code, course as ExistingCourse);
                latestCatalogYears.set(
                    course.id,
                    Math.max(
                        latestCatalogYears.get(course.id) ?? 0,
                        source.catalog.year
                    )
                );
                if (!existingCourse)
                    context.changes.push({
                        entity: "Course",
                        operation: "create",
                        key: { id: course.id, code: source.code },
                        before: null,
                        after: { ...courseData, code: source.code }
                    });
                else if (courseChanged)
                    context.changes.push({
                        entity: "Course",
                        operation: "update",
                        key: { id: course.id, code: source.code },
                        changedFields: [
                            ...(existingCourse.code !== source.code
                                ? ["code"]
                                : []),
                            ...(existingCourse.name !== courseData.name
                                ? ["name"]
                                : [])
                        ],
                        before: {
                            code: existingCourse.code,
                            name: existingCourse.name,
                            credits: existingCourse.credits
                        },
                        after: { code: source.code, ...courseData }
                    });
                if (context.coursesOnly) {
                    await tx.$executeRawUnsafe(
                        `RELEASE SAVEPOINT ${savepoint}`
                    );
                    imported += 1;
                    continue;
                }
                const coordinatorName =
                    typeof source.discipline.coordinator === "string"
                        ? source.discipline.coordinator.trim()
                        : source.discipline.coordinator?.name.trim();
                const coordinator = coordinatorName
                    ? coordinatorByName.get(normalizeName(coordinatorName))
                    : undefined;
                const coordinatorId =
                    coordinator?.id ??
                    (coordinatorName
                        ? (
                              await tx.coordinator.create({
                                  data: { name: coordinatorName }
                              })
                          ).id
                        : null);
                if (coordinatorName && !coordinator) {
                    const created = {
                        id: coordinatorId as number,
                        name: coordinatorName
                    };
                    coordinatorByName.set(
                        normalizeName(coordinatorName),
                        created
                    );
                    context.changes.push({
                        entity: "Coordinator",
                        operation: "create",
                        key: { name: coordinatorName },
                        before: null,
                        after: created
                    });
                }
                const data = {
                    name: source.discipline.name.trim(),
                    credits: source.discipline.credits,
                    coordinatorId,
                    ...source.discipline.workload,
                    offeringPeriod: period(source.discipline.offeringPeriod),
                    evaluation: evaluation(source.discipline.evaluation),
                    finalExam: source.discipline.finalExam,
                    minimumAttendancePercent:
                        source.discipline.minimumAttendancePercent,
                    syllabus: source.discipline.syllabus,
                    bibliography: source.discipline.bibliography,
                    sourceUrl:
                        source.discipline.sourceUrl ?? source.catalog.sourceUrl
                };
                if (source.discipline.offeringPeriod && !data.offeringPeriod)
                    context.errors.push(
                        issue("Período de oferecimento desconhecido", {
                            catalogYear: source.catalog.year,
                            code: source.code,
                            actual: source.discipline.offeringPeriod
                        })
                    );
                if (source.discipline.evaluation && !data.evaluation)
                    context.errors.push(
                        issue("Modo de avaliação desconhecido", {
                            catalogYear: source.catalog.year,
                            code: source.code,
                            actual: source.discipline.evaluation
                        })
                    );
                const key = `${catalogId}:${course.id}`;
                expectedCatalogCourseKeys.add(key);
                const existing = catalogCourseByKey.get(key);
                const changedFields = existing
                    ? Object.keys(data).filter(
                          (field) =>
                              JSON.stringify(
                                  existing[field as keyof typeof existing]
                              ) !==
                              JSON.stringify(data[field as keyof typeof data])
                      )
                    : [];
                const persisted = existing
                    ? changedFields.length
                        ? await tx.catalogCourse.update({
                              where: { id: existing.id },
                              data
                          })
                        : existing
                    : await tx.catalogCourse.create({
                          data: { catalogId, courseId: course.id, ...data }
                      });
                catalogCourseByKey.set(key, persisted);
                if (!existing)
                    context.changes.push({
                        entity: "CatalogCourse",
                        operation: "create",
                        key: {
                            id: persisted.id,
                            catalogId,
                            courseId: course.id
                        },
                        before: null,
                        after: data
                    });
                else if (changedFields.length)
                    context.changes.push({
                        entity: "CatalogCourse",
                        operation: "update",
                        key: {
                            id: persisted.id,
                            catalogId,
                            courseId: course.id
                        },
                        changedFields,
                        before: Object.fromEntries(
                            changedFields.map((field) => [
                                field,
                                existing[field as keyof typeof existing]
                            ])
                        ),
                        after: Object.fromEntries(
                            changedFields.map((field) => [
                                field,
                                data[field as keyof typeof data]
                            ])
                        )
                    });
                await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
                imported += 1;
            } catch (error) {
                await tx.$executeRawUnsafe(
                    `ROLLBACK TO SAVEPOINT ${savepoint}`
                );
                await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
                context.changes.splice(changeStart);
                context.errors.push(error);
                skipped += 1;
                context.logger.warn(
                    {
                        err: error,
                        catalogYear: source.catalog.year,
                        code: source.code
                    },
                    "Disciplina ignorada"
                );
            }
        }
        const staleCatalogCourses = context.reconcileMissingCatalogCourses
            ? catalogCourseRows.filter(
                  (row) =>
                      !expectedCatalogCourseKeys.has(
                          `${row.catalogId}:${row.courseId}`
                      )
              )
            : [];
        if (staleCatalogCourses.length > 0) {
            await tx.catalogCourse.deleteMany({
                where: {
                    id: {
                        in: staleCatalogCourses.map(({ id }) => id)
                    }
                }
            });
            for (const stale of staleCatalogCourses)
                context.changes.push({
                    entity: "CatalogCourse",
                    operation: "delete",
                    key: {
                        id: stale.id,
                        catalogId: stale.catalogId,
                        courseId: stale.courseId
                    },
                    before: stale,
                    after: null
                });
        }
        return {
            catalogs: context.catalogs.length,
            disciplines,
            imported,
            skipped,
            removed: staleCatalogCourses.length
        };
    });
    return result;
}

export function parseSpecialRequirement(code: string) {
    const normalizedCode = normalizeCourseCode(code);
    if (normalizedCode === "AA200")
        return {
            specialRequirementType: "AUTHORIZATION" as const,
            specialRequirementValue: 0
        };
    const progressionCoefficient = /^AA4(\d{2})$/.exec(normalizedCode);
    if (!progressionCoefficient) return null;
    return {
        specialRequirementType: "PROGRESSION_COEFFICIENT" as const,
        specialRequirementValue: Number(progressionCoefficient[1])
    };
}

function canonicalPrerequisiteItem(item: PrerequisiteItem) {
    return "courseId" in item
        ? `COURSE:${item.courseId}:${item.fulfillment}`
        : `SPECIAL:${item.specialRequirementType}:${item.specialRequirementValue}`;
}

function prerequisiteGroups(
    source: Discipline,
    courseByCode: Map<string, ExistingCourse>,
    catalogYear: number,
    code: string
) {
    const groups: Array<{
        items: PrerequisiteItem[];
    }> = [];
    for (const group of source.prerequisites?.any ?? []) {
        const items: PrerequisiteItem[] = [];
        for (const raw of group.all) {
            if (
                typeof raw !== "string" &&
                "type" in raw &&
                raw.type === "authorization"
            ) {
                items.push({
                    specialRequirementType: "AUTHORIZATION",
                    specialRequirementValue: 0
                });
                continue;
            }
            if (
                typeof raw !== "string" &&
                "type" in raw &&
                raw.type === "progression-coefficient"
            ) {
                items.push({
                    specialRequirementType: "PROGRESSION_COEFFICIENT",
                    specialRequirementValue: raw.minimum
                });
                continue;
            }
            const input =
                typeof raw === "string"
                    ? {
                          code: raw,
                          kind: /^\s*\*/.test(raw)
                              ? "PARTIAL"
                              : /^AA(?:200|4\d{2})$/i.test(
                                      normalizeCourseCode(raw)
                                  )
                                ? "SPECIAL"
                                : "FULL"
                      }
                    : "type" in raw && raw.type === "course"
                      ? {
                            code: raw.code,
                            kind: raw.fulfillment
                        }
                      : raw;
            const prerequisiteCode = normalizeCourseCode(
                input.code.replace(/^\s*\*/, "")
            );
            const specialRequirement =
                parseSpecialRequirement(prerequisiteCode);
            if (input.kind === "SPECIAL") {
                if (!specialRequirement)
                    throw issue("Requisito especial desconhecido", {
                        catalogYear,
                        code,
                        prerequisite: raw
                    });
                items.push(specialRequirement);
                continue;
            }
            if (specialRequirement)
                throw issue("Requisito especial com classificação inválida", {
                    catalogYear,
                    code,
                    prerequisite: raw
                });
            const course = courseByCode.get(prerequisiteCode);
            if (!course)
                throw issue("Disciplina de pré-requisito não encontrada", {
                    catalogYear,
                    code,
                    prerequisite: prerequisiteCode
                });
            items.push({
                courseId: course.id,
                fulfillment: input.kind as CatalogCoursePrerequisiteFulfillment
            });
        }
        groups.push({ items });
    }
    const seen = new Set<string>();
    return groups.filter((group) => {
        const key = JSON.stringify(
            group.items.map(canonicalPrerequisiteItem).sort()
        );
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function canonicalGroups(groups: Array<{ items: PrerequisiteItem[] }>) {
    return groups
        .map((group) => group.items.map(canonicalPrerequisiteItem).sort())
        .sort();
}

async function injectRelationshipsPhase(
    context: PhaseContext,
    report?: FlexibleCatalogReport
) {
    await ensureCatalogs(context);
    const database = phaseDatabase(context);
    const sources = sourcesOf(context.catalogs);
    const years = [...new Set(context.catalogs.map(({ year }) => year))];
    const catalogRows = await database.catalog.findMany({
        where: { year: { in: years } }
    });
    const catalogIds = new Map(catalogRows.map((row) => [row.year, row.id]));
    const prerequisiteCodes = sources.flatMap(({ discipline }) =>
        (discipline.prerequisites?.any ?? []).flatMap(({ all }) =>
            all.flatMap((item) => {
                const code = rawPrerequisiteCode(item);
                return code
                    ? [normalizeCourseCode(code.replace(/^\s*\*/, ""))]
                    : [];
            })
        )
    );
    const codes = [
        ...new Set(
            sources
                .map(({ code }) => code)
                .concat(prerequisiteCodes)
                .filter(Boolean)
        )
    ];
    const courseCodes = [
        ...new Set(codes.flatMap((code) => [code, legacyCourseCode(code)]))
    ];
    const [courseRows, catalogCourseRows] = await Promise.all([
        database.course.findMany({
            where: { code: { in: courseCodes } },
            select: {
                id: true,
                code: true,
                name: true,
                credits: true,
                unitId: true
            }
        }),
        database.catalogCourse.findMany({
            where: { catalogId: { in: [...catalogIds.values()] } },
            include: { prerequisites: { include: { items: true } } }
        })
    ]);
    const courseByCode = new Map<string, ExistingCourse>();
    for (const row of courseRows) {
        const code = normalizeCourseCode(row.code);
        const existing = courseByCode.get(code);
        if (!existing || row.code === code) courseByCode.set(code, row);
    }
    const catalogCourseByKey = new Map(
        catalogCourseRows.map((row) => [
            `${row.catalogId}:${row.courseId}`,
            row
        ])
    );
    let imported = 0;
    let skipped = 0;
    let savepointCounter = 0;
    const result = await phaseTransaction(context, async (tx) => {
        await setTransactionLimits(tx, context.transactionTimeout);
        for (const source of sources) {
            const catalogId = catalogIds.get(source.catalog.year);
            const course = courseByCode.get(source.code);
            const existing =
                catalogId && course
                    ? catalogCourseByKey.get(`${catalogId}:${course.id}`)
                    : undefined;
            const savepoint = `relationship_phase_${savepointCounter++}`;
            try {
                await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`);
                if (!catalogId || !course || !existing)
                    throw issue("Disciplina base não encontrada", {
                        catalogYear: source.catalog.year,
                        code: source.code
                    });
                const groups = prerequisiteGroups(
                    source.discipline,
                    courseByCode,
                    source.catalog.year,
                    source.code
                );
                const before = canonicalGroups(
                    existing.prerequisites.map((group) => ({
                        items: group.items.map((item) => {
                            if (item.courseId !== null) {
                                if (!item.fulfillment)
                                    throw issue(
                                        "Pré-requisito de disciplina persistido sem integralização",
                                        { id: item.id }
                                    );
                                return {
                                    courseId: item.courseId,
                                    fulfillment: item.fulfillment
                                };
                            }
                            if (
                                !item.specialRequirementType ||
                                item.specialRequirementValue === null
                            )
                                throw issue(
                                    "Pré-requisito especial persistido incompleto",
                                    { id: item.id }
                                );
                            return {
                                specialRequirementType:
                                    item.specialRequirementType,
                                specialRequirementValue:
                                    item.specialRequirementValue
                            };
                        })
                    }))
                );
                const after = canonicalGroups(groups);
                if (JSON.stringify(before) === JSON.stringify(after)) {
                    await tx.$executeRawUnsafe(
                        `RELEASE SAVEPOINT ${savepoint}`
                    );
                    imported += 1;
                    continue;
                }
                await tx.catalogCoursePrerequisiteGroup.deleteMany({
                    where: { catalogCourseId: existing.id }
                });
                for (const group of groups)
                    await tx.catalogCoursePrerequisiteGroup.create({
                        data: {
                            catalogCourseId: existing.id,
                            items: { create: group.items }
                        }
                    });
                await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
                context.changes.push({
                    entity: "CatalogCourse",
                    operation: "update",
                    key: {
                        id: existing.id,
                        catalogId,
                        courseId: course.id
                    },
                    changedFields: ["prerequisites"],
                    before: { groups: before },
                    after: { groups: after }
                });
                imported += 1;
            } catch (error) {
                await tx.$executeRawUnsafe(
                    `ROLLBACK TO SAVEPOINT ${savepoint}`
                );
                await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
                skipped += 1;
                if (report)
                    report.relationshipIssues.push({
                        year: source.catalog.year,
                        code: source.code,
                        issue: error instanceof Error ? error.message : error
                    });
                else context.errors.push(error);
                context.logger.warn(
                    {
                        err: error,
                        catalogYear: source.catalog.year,
                        code: source.code
                    },
                    "Relações da disciplina ignoradas"
                );
            }
        }
        return { disciplines: sources.length, imported, skipped };
    });
    return result;
}

export type FlexibleCatalogReport = {
    runId: string;
    dryRun: boolean;
    inputSha256: string;
    databaseBeforeSha256?: string;
    databaseAfterSha256?: string;
    outcome: "prepared" | "preview" | "applied" | "failed";
    inputPath: string;
    snapshotId?: string;
    years: number[];
    sourceIssues: unknown[];
    relationshipIssues: Array<{
        year: number;
        code: string;
        issue: unknown;
    }>;
    records: Array<{
        year: number;
        code: string;
        sourceUrl: string;
        sourceName: unknown;
        sourceCredits: unknown;
        course: "accepted" | "pending";
        annual: "accepted" | "pending";
        reasons: unknown[];
    }>;
    creditConflicts: Array<{
        year: number;
        code: string;
        sourceUrl: string;
        preservedCredits: number;
        incomingCredits: number;
    }>;
    changes: PhaseContext["changes"];
};

export function classifyFlexibleCatalogSources(
    catalogs: Catalog[],
    sourceIssues: unknown[]
) {
    const issues = sourceIssues.filter(
        (value): value is Record<string, unknown> =>
            Boolean(value) && typeof value === "object"
    );
    for (const value of issues) {
        if (isIgnoredSourceIssue(value)) continue;
        const path = typeof value.path === "string" ? value.path : "";
        if (
            !path.startsWith("disciplines.") &&
            !["load-error", "missing-required-section"].includes(
                String(value.code)
            )
        )
            throw new Error("Issue sem escopo seguro para importação flexível");
    }
    const keys = new Set<string>();
    const declarations = new Map<string, CatalogCourse["prerequisites"]>(
        catalogs.flatMap((catalog) =>
            catalog.courses.map(
                (course) =>
                    [
                        `${catalog.year}:${normalizeCourseCode(course.code)}`,
                        course.prerequisites
                    ] as const
            )
        )
    );
    return sourcesOf(catalogs).map((source) => {
        const key = `${source.catalog.year}:${source.code}`;
        if (keys.has(key)) throw new Error(`Disciplina duplicada: ${key}`);
        keys.add(key);
        const reasons = issues.filter((value) => {
            if (isIgnoredSourceIssue(value)) return false;
            const match = String(value.path ?? "").match(
                /^disciplines\.([^.]+)(?:\.|$)/
            );
            if (match) return normalizeCourseCode(match[1]) === source.code;
            const input = value.input as { url?: string } | undefined;
            return Boolean(
                input?.url && input.url === source.discipline.sourceUrl
            );
        });
        const workloadFields = new Set([
            "theoreticalHours",
            "practicalHours",
            "laboratoryHours",
            "guidedActivityHours",
            "distanceHours",
            "guidedExtensionHours",
            "practicalExtensionHours",
            "weeks",
            "weeklyClassHours",
            "classroomHours"
        ]);
        const value = source.discipline;
        if (
            !value.workload ||
            typeof value.workload !== "object" ||
            Object.entries(value.workload).some(
                ([field, hours]) =>
                    !workloadFields.has(field) ||
                    (hours !== null && (!Number.isInteger(hours) || hours < 0))
            )
        )
            reasons.push(
                issue("Carga horária inválida", {
                    path: `disciplines.${source.code}.workload`
                })
            );
        if (value.offeringPeriod && !period(value.offeringPeriod))
            reasons.push(issue("Período de oferecimento desconhecido"));
        if (value.evaluation && !evaluation(value.evaluation))
            reasons.push(issue("Modo de avaliação desconhecido"));
        if (value.finalExam !== null && typeof value.finalExam !== "boolean")
            reasons.push(issue("Indicador de exame inválido"));
        if (
            value.minimumAttendancePercent !== null &&
            (typeof value.minimumAttendancePercent !== "number" ||
                !Number.isFinite(value.minimumAttendancePercent) ||
                value.minimumAttendancePercent < 0 ||
                value.minimumAttendancePercent > 100)
        )
            reasons.push(issue("Frequência mínima inválida"));
        for (const field of ["syllabus", "bibliography"] as const)
            if (value[field] !== null && typeof value[field] !== "string")
                reasons.push(issue("Campo textual inválido", { field }));
        const declaredPrerequisites = declarations.get(key);
        const validMetadata =
            /^(?:[A-Z]{1,3}\d{3,4}|F \d{3,4})$/.test(source.code) &&
            typeof source.discipline.name === "string" &&
            Boolean(source.discipline.name.trim()) &&
            /\p{L}/u.test(source.discipline.name) &&
            Number.isInteger(source.discipline.credits) &&
            (source.discipline.credits as number) >= 0 &&
            (source.discipline.credits as number) <= 2147483647 &&
            !reasons.some(
                (value) =>
                    /\.(?:code|name|credits)$/.test(String(value.path ?? "")) ||
                    String(value.path ?? "") === `disciplines.${source.code}` ||
                    value.code === "load-error"
            );
        return { source, validMetadata, reasons, declaredPrerequisites };
    });
}

async function injectFlexibleCatalogDisciplines(
    context: InjectionContext,
    catalogs: Catalog[],
    sourceIssues: unknown[],
    options: {
        transactionTimeout: number;
        transactionMaxWait: number;
        dryRun: boolean;
        reportPath?: string;
        expectedPreviewPath?: string;
        reconcileMissingCatalogCourses: boolean;
    }
): Promise<FlexibleCatalogReport> {
    const classified = classifyFlexibleCatalogSources(catalogs, sourceIssues);
    const valid = classified.filter((item) => item.validMetadata);
    const selectCatalogs = (sources: CatalogCourseSource[]) =>
        catalogs.map((catalog) => ({
            ...catalog,
            courses: sources
                .filter((source) => source.catalog === catalog)
                .map((source) => source.discipline)
        }));
    const report: FlexibleCatalogReport = {
        runId: context.runId,
        dryRun: options.dryRun,
        inputSha256: catalogInputSha256({
            catalogs,
            sourceIssues,
            snapshotId: context.auditContext.snapshotId
        }),
        outcome: "prepared",
        inputPath: context.inputPath,
        snapshotId: context.auditContext.snapshotId,
        years: catalogs.map((catalog) => catalog.year),
        sourceIssues,
        relationshipIssues: [],
        records: [],
        creditConflicts: [],
        changes: []
    };
    if (!options.reportPath)
        throw new Error(
            "Modo flexível exige caminho de relatório por execução"
        );
    const expectedPreview = options.expectedPreviewPath
        ? (JSON.parse(
              await readFile(options.expectedPreviewPath, "utf8")
          ) as FlexibleCatalogReport)
        : undefined;
    if (expectedPreview && options.dryRun)
        throw new Error("--expected-preview exige aplicação");
    await writeFile(
        options.reportPath,
        JSON.stringify(report, null, 2) + "\n",
        { mode: 0o600, flag: "wx" }
    );
    try {
        await withAuditTransaction(
            context.prisma,
            context.auditContext,
            async (transaction) => {
                report.databaseBeforeSha256 =
                    await lockCatalogState(transaction);
                if (expectedPreview)
                    assertCatalogPreview(
                        expectedPreview,
                        report.inputSha256,
                        report.databaseBeforeSha256
                    );
                const base: PhaseContext = {
                    prisma: context.prisma,
                    auditContext: context.auditContext,
                    catalogs: selectCatalogs(valid.map((item) => item.source)),
                    logger: context.logger,
                    changes: report.changes,
                    errors: [],
                    transactionTimeout: options.transactionTimeout,
                    transactionMaxWait: options.transactionMaxWait,
                    reconcileMissingCatalogCourses: false,
                    transaction
                };
                const before = await transaction.course.findMany({
                    select: { code: true, credits: true }
                });
                const credits = new Map(
                    before.map((course) => [
                        normalizeCourseCode(course.code),
                        course.credits
                    ])
                );
                for (const { source } of valid) {
                    const preserved = credits.get(source.code);
                    if (
                        preserved !== undefined &&
                        preserved !== source.discipline.credits
                    )
                        report.creditConflicts.push({
                            year: source.catalog.year,
                            code: source.code,
                            sourceUrl:
                                source.discipline.sourceUrl ??
                                source.catalog.sourceUrl,
                            preservedCredits: preserved,
                            incomingCredits: source.discipline.credits as number
                        });
                    if (preserved === undefined)
                        credits.set(
                            source.code,
                            source.discipline.credits as number
                        );
                }
                await injectCatalogPhase({ ...base, coursesOnly: true });
                if (base.errors.length)
                    throw new Error(
                        "Falha inesperada ao cadastrar disciplinas"
                    );
                const rows = await transaction.course.findMany({
                    select: {
                        id: true,
                        code: true,
                        name: true,
                        credits: true,
                        unitId: true
                    }
                });
                const byCode = new Map(
                    rows.map((course) => [
                        normalizeCourseCode(course.code),
                        course
                    ])
                );
                const accepted: CatalogCourseSource[] = [];
                for (const item of classified) {
                    const { source } = item;
                    const reasons: unknown[] = [...item.reasons];
                    if (!item.validMetadata)
                        reasons.push(
                            issue(
                                "Código, nome ou créditos sem comprovação válida"
                            )
                        );
                    if (item.validMetadata && reasons.length === 0) {
                        try {
                            const prerequisites = item.declaredPrerequisites;
                            if (
                                !prerequisites ||
                                !Array.isArray(prerequisites.any)
                            )
                                throw issue("Pré-requisitos não declarados");
                            for (const group of prerequisites.any)
                                if (
                                    !Array.isArray(group.all) ||
                                    group.all.length === 0
                                )
                                    throw issue(
                                        "Grupo de pré-requisitos vazio ou inválido"
                                    );
                            prerequisiteGroups(
                                source.discipline,
                                byCode,
                                source.catalog.year,
                                source.code
                            );
                        } catch (error) {
                            reasons.push(
                                error instanceof Error
                                    ? { message: error.message }
                                    : error
                            );
                        }
                    }
                    if (item.validMetadata && reasons.length === 0)
                        accepted.push(source);
                    report.records.push({
                        year: source.catalog.year,
                        code: source.code,
                        sourceUrl:
                            source.discipline.sourceUrl ??
                            source.catalog.sourceUrl,
                        sourceName: source.discipline.name,
                        sourceCredits: source.discipline.credits,
                        course: item.validMetadata ? "accepted" : "pending",
                        annual:
                            item.validMetadata && reasons.length === 0
                                ? "accepted"
                                : "pending",
                        reasons
                    });
                }
                const reconcileMissingCatalogCourses =
                    Boolean(options.reconcileMissingCatalogCourses) &&
                    accepted.length === classified.length &&
                    classified.every((item) => item.reasons.length === 0);
                const annual = {
                    ...base,
                    catalogs: selectCatalogs(accepted),
                    reconcileMissingCatalogCourses
                };
                await injectCatalogPhase(annual);
                await injectRelationshipsPhase(annual, report);
                if (base.errors.length)
                    throw new Error(
                        "Falha inesperada ao persistir registros anuais; lote revertido"
                    );
                report.databaseAfterSha256 =
                    await lockCatalogState(transaction);
                if (
                    expectedPreview &&
                    expectedPreview.databaseAfterSha256 !==
                        report.databaseAfterSha256
                )
                    throw new Error(
                        "Resultado divergiu do preview; transação revertida"
                    );
                await writeFile(
                    options.reportPath!,
                    JSON.stringify(report, null, 2) + "\n",
                    { mode: 0o600 }
                );
                if (options.dryRun)
                    throw new CatalogDisciplinesDryRunRollback(
                        "Preview flexível concluído"
                    );
            },
            {
                timeout: options.transactionTimeout,
                maxWait: options.transactionMaxWait
            }
        );
    } catch (error) {
        if (!(error instanceof CatalogDisciplinesDryRunRollback)) {
            report.outcome = "failed";
            await writeFile(
                options.reportPath,
                JSON.stringify(report, null, 2) + "\n",
                { mode: 0o600 }
            );
            throw error;
        }
    }
    report.outcome = options.dryRun ? "preview" : "applied";
    if (options.reportPath)
        await writeFile(
            options.reportPath,
            JSON.stringify(report, null, 2) + "\n",
            { mode: 0o600 }
        );
    for (const change of report.changes) context.logger.change(change);
    context.logger.info(
        {
            dryRun: options.dryRun,
            annualAccepted: report.records.filter(
                (item) => item.annual === "accepted"
            ).length,
            pending: report.records.filter((item) => item.annual === "pending")
                .length,
            creditConflicts: report.creditConflicts.length,
            relationshipIssues: report.relationshipIssues.length,
            reportPath: options.reportPath
        },
        "Importação flexível de disciplinas concluída"
    );
    return report;
}
