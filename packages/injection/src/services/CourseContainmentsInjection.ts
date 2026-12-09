import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { withAuditTransaction } from "../audit-context.js";
import { legacyCourseCode, normalizeCourseCode } from "./course-code.js";
import type { InjectionContext } from "./InjectionTypes.js";

const codeSchema = z
    .string()
    .transform(normalizeCourseCode)
    .pipe(z.string().regex(/^(?:[A-Z]{1,3}\d{3,4}|F \d{3,4})$/));
const memberSchema = z.object({
    code: codeSchema,
    prerequisiteOnlyMarker: z.boolean()
});
const inputSchema = z.object({
    data: z.object({
        coverage: z.object({
            expectedInitials: z.array(z.string().regex(/^[A-Z]$/)).min(1),
            loadedInitials: z.array(z.string().regex(/^[A-Z]$/)).min(1),
            failedInitials: z.array(z.string()),
            complete: z.literal(true)
        }),
        relations: z
            .array(
                z.object({
                    targetCode: codeSchema,
                    groups: z
                        .array(
                            z.object({ members: z.array(memberSchema).min(1) })
                        )
                        .min(1)
                })
            )
            .min(1)
    }),
    issues: z.array(
        z.object({ blocksCompleteness: z.boolean().optional() }).passthrough()
    ),
    pages: z.array(z.unknown())
});

type SourceMember = z.infer<typeof memberSchema>;
type Member = { courseId: number; prerequisiteOnly: boolean };

function sourceGroupKey(group: SourceMember[]) {
    return JSON.stringify(
        [
            ...new Set(
                group.map((member) =>
                    JSON.stringify([member.code, member.prerequisiteOnlyMarker])
                )
            )
        ].sort()
    );
}

export function containmentGroupKey(members: readonly Member[]) {
    return JSON.stringify(
        [
            ...new Set(
                members.map((member) =>
                    JSON.stringify([member.courseId, member.prerequisiteOnly])
                )
            )
        ].sort()
    );
}

export function validateCourseContainments(value: unknown) {
    const input = inputSchema.parse(value);
    const { coverage } = input.data;
    const expected = [...coverage.expectedInitials].sort();
    const loaded = [...coverage.loadedInitials].sort();
    if (
        new Set(expected).size !== expected.length ||
        new Set(loaded).size !== loaded.length ||
        JSON.stringify(expected) !== JSON.stringify(loaded) ||
        coverage.failedInitials.length > 0 ||
        input.issues.some((issue) => issue.blocksCompleteness !== false)
    )
        throw new Error(
            "Coleta de continências incompleta ou com issues bloqueantes"
        );
    const relations = new Map<string, SourceMember[][]>();
    for (const relation of input.data.relations) {
        const groups = new Map<string, SourceMember[]>();
        for (const group of relation.groups) {
            const members = [
                ...new Map(
                    group.members.map((member) => [
                        JSON.stringify([
                            member.code,
                            member.prerequisiteOnlyMarker
                        ]),
                        member
                    ])
                ).values()
            ];
            groups.set(sourceGroupKey(members), members);
        }
        const prepared = [...groups.entries()].sort(([left], [right]) =>
            left.localeCompare(right)
        );
        const previous = relations.get(relation.targetCode);
        if (
            previous &&
            JSON.stringify(previous.map(sourceGroupKey).sort()) !==
                JSON.stringify(prepared.map(([key]) => key))
        )
            throw new Error(
                `Continências conflitantes para ${relation.targetCode}`
            );
        if (!previous)
            relations.set(
                relation.targetCode,
                prepared.map(([, members]) => members)
            );
    }
    return relations;
}

export type CourseContainmentsInjectionOptions = {
    mode?: "strict" | "partial";
    expectedPlanHash?: string;
    dryRun?: boolean;
    transactionTimeout?: number;
    transactionMaxWait?: number;
};
const optionsSchema = z
    .object({
        mode: z.enum(["strict", "partial"]).default("strict"),
        expectedPlanHash: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        dryRun: z.boolean().default(false),
        transactionTimeout: z.number().int().positive().default(120_000),
        transactionMaxWait: z.number().int().positive().default(10_000)
    })
    .strict();

export async function injectCourseContainments(
    context: InjectionContext,
    options: CourseContainmentsInjectionOptions = {}
) {
    const settings = optionsSchema.parse(options);
    context.signal?.throwIfAborted();
    const bytes = await readFile(context.inputPath);
    const sourceSha256 = createHash("sha256").update(bytes).digest("hex");
    const source = validateCourseContainments(
        JSON.parse(bytes.toString("utf8"))
    );
    const codes = [
        ...new Set(
            [...source].flatMap(([code, groups]) => [
                code,
                ...groups.flatMap((group) => group.map((member) => member.code))
            ])
        )
    ];
    const summary = await withAuditTransaction(
        context.prisma,
        context.auditContext,
        async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('course-containments'))`;
            context.signal?.throwIfAborted();
            const courses = await tx.course.findMany({
                where: {
                    code: {
                        in: [
                            ...new Set(
                                codes.flatMap((code) => [
                                    code,
                                    legacyCourseCode(code)
                                ])
                            )
                        ]
                    }
                },
                select: { id: true, code: true }
            });
            const ids = new Map<string, number>();
            for (const course of courses) {
                const code = normalizeCourseCode(course.code);
                if (ids.has(code) && ids.get(code) !== course.id)
                    throw new Error(`Código de disciplina ambíguo: ${code}`);
                ids.set(code, course.id);
            }
            const missingCodes = codes.filter((code) => !ids.has(code)).sort();
            if (missingCodes.length > 0 && settings.mode === "strict") {
                context.logger.error(
                    {
                        event: "course-containments.missing-courses",
                        missingCodes
                    },
                    "Disciplinas de continência ausentes"
                );
                throw new Error(
                    `Disciplinas ausentes: ${missingCodes.join(", ")}`
                );
            }
            const pending: Array<{
                code: string;
                reason: "missing-target" | "missing-members";
                groups: SourceMember[][];
                missingCodes: string[];
            }> = [];
            const eligible = new Map<string, SourceMember[][]>();
            let completeRelations = 0;
            let partialRelations = 0;
            for (const [code, groups] of source) {
                if (!ids.has(code)) {
                    pending.push({
                        code,
                        reason: "missing-target",
                        groups,
                        missingCodes: [code]
                    });
                    continue;
                }
                const accepted = groups.filter((group) =>
                    group.every((member) => ids.has(member.code))
                );
                const rejected = groups.filter((group) =>
                    group.some((member) => !ids.has(member.code))
                );
                if (rejected.length)
                    pending.push({
                        code,
                        reason: "missing-members",
                        groups: rejected,
                        missingCodes: [
                            ...new Set(
                                rejected.flatMap((group) =>
                                    group
                                        .filter(
                                            (member) => !ids.has(member.code)
                                        )
                                        .map((member) => member.code)
                                )
                            )
                        ].sort()
                    });
                if (!accepted.length) continue;
                eligible.set(code, accepted);
                if (rejected.length) partialRelations++;
                else completeRelations++;
            }
            const desired = new Map(
                [...eligible].map(([code, groups]) => [
                    ids.get(code)!,
                    groups.map((group) =>
                        group.map((member) => ({
                            courseId: ids.get(member.code)!,
                            prerequisiteOnly: member.prerequisiteOnlyMarker
                        }))
                    )
                ])
            );
            const existing = await tx.courseContainment.findMany({
                include: { groups: { include: { members: true } } }
            });
            const existingByCourse = new Map(
                existing.map((relation) => [relation.courseId, relation])
            );
            const planHash = createHash("sha256")
                .update(
                    JSON.stringify({
                        sourceSha256,
                        mode: settings.mode,
                        courses: [...ids].sort(([a], [b]) =>
                            a.localeCompare(b)
                        ),
                        existing: existing
                            .map((relation) => ({
                                courseId: relation.courseId,
                                groups: relation.groups
                                    .map((group) =>
                                        containmentGroupKey(group.members)
                                    )
                                    .sort()
                            }))
                            .sort((a, b) => a.courseId - b.courseId)
                    })
                )
                .digest("hex");
            if (
                settings.expectedPlanHash &&
                settings.expectedPlanHash !== planHash
            )
                throw new Error(
                    "Plano de continências mudou; execute nova prévia"
                );
            if (
                settings.mode === "partial" &&
                !settings.dryRun &&
                !settings.expectedPlanHash
            )
                throw new Error(
                    "Carga parcial requer expectedPlanHash de uma prévia"
                );
            const removed =
                settings.mode === "strict"
                    ? existing.filter(
                          (relation) => !desired.has(relation.courseId)
                      )
                    : [];
            const newCourseIds: number[] = [];
            const updatedIds: number[] = [];
            const deletedGroupIds: number[] = [];
            const newGroups: Array<{ courseId: number; members: Member[] }> =
                [];
            let deletedMembers = removed.reduce(
                (sum, relation) =>
                    sum +
                    relation.groups.reduce(
                        (count, group) => count + group.members.length,
                        0
                    ),
                0
            );
            for (const [courseId, groups] of desired) {
                const relation = existingByCourse.get(courseId);
                if (!relation) newCourseIds.push(courseId);
                const wanted = new Map(
                    groups.map((members) => [
                        containmentGroupKey(members),
                        members
                    ])
                );
                const kept = new Set<string>();
                const removedGroupCount = deletedGroupIds.length;
                for (const group of relation?.groups ?? []) {
                    const key = containmentGroupKey(group.members);
                    if (wanted.has(key) && !kept.has(key)) kept.add(key);
                    else {
                        deletedGroupIds.push(group.id);
                        deletedMembers += group.members.length;
                    }
                }
                const added = [...wanted].filter(([key]) => !kept.has(key));
                for (const [, members] of added)
                    newGroups.push({ courseId, members });
                if (
                    relation &&
                    (added.length > 0 ||
                        deletedGroupIds.length > removedGroupCount)
                )
                    updatedIds.push(relation.id);
            }
            const result = {
                mode: settings.mode,
                sourceSha256,
                planHash,
                completeRelations,
                partialRelations,
                preservedRelations: existing.filter(
                    (relation) =>
                        !desired.has(relation.courseId) &&
                        settings.mode === "partial"
                ).length,
                missingCodes,
                pending,
                dryRun: settings.dryRun,
                relations: desired.size,
                groups: [...desired.values()].reduce(
                    (sum, groups) => sum + groups.length,
                    0
                ),
                members: [...desired.values()].reduce(
                    (sum, groups) =>
                        sum +
                        groups.reduce(
                            (count, group) => count + group.length,
                            0
                        ),
                    0
                ),
                created: newCourseIds.length,
                updated: updatedIds.length,
                deleted: removed.length,
                groupsCreated: newGroups.length,
                groupsDeleted:
                    deletedGroupIds.length +
                    removed.reduce(
                        (sum, relation) => sum + relation.groups.length,
                        0
                    ),
                membersCreated: newGroups.reduce(
                    (sum, group) => sum + group.members.length,
                    0
                ),
                membersDeleted: deletedMembers
            };
            if (settings.dryRun) return result;
            const chunks = <T>(items: T[]) =>
                Array.from({ length: Math.ceil(items.length / 1000) }, (_, i) =>
                    items.slice(i * 1000, (i + 1) * 1000)
                );
            const containmentIds = new Map(
                existing.map((relation) => [relation.courseId, relation.id])
            );
            for (const batch of chunks(newCourseIds)) {
                context.signal?.throwIfAborted();
                const created = await tx.courseContainment.createManyAndReturn({
                    data: batch.map((courseId) => ({ courseId })),
                    select: { id: true, courseId: true }
                });
                for (const relation of created)
                    containmentIds.set(relation.courseId, relation.id);
            }
            for (const batch of chunks(removed.map((relation) => relation.id)))
                await tx.courseContainment.deleteMany({
                    where: { id: { in: batch } }
                });
            for (const batch of chunks(deletedGroupIds))
                await tx.courseContainmentGroup.deleteMany({
                    where: { id: { in: batch } }
                });
            for (const batch of chunks(newGroups)) {
                context.signal?.throwIfAborted();
                const allocated = await tx.$queryRaw<Array<{ id: number }>>`
                SELECT nextval('data."CourseContainmentGroup_id_seq"')::int AS id
                FROM generate_series(1, ${batch.length}::int)
            `;
                const rows = batch.map((group, i) => ({
                    id: allocated[i].id,
                    containmentId: containmentIds.get(group.courseId)!
                }));
                await tx.courseContainmentGroup.createMany({ data: rows });
                const members = batch.flatMap((group, i) =>
                    group.members.map((member) => ({
                        ...member,
                        groupId: rows[i].id
                    }))
                );
                for (const memberBatch of chunks(members)) {
                    context.signal?.throwIfAborted();
                    await tx.courseContainmentMember.createMany({
                        data: memberBatch
                    });
                }
            }
            for (const batch of chunks(updatedIds))
                await tx.courseContainment.updateMany({
                    where: { id: { in: batch } },
                    data: { updatedAt: new Date() }
                });
            context.signal?.throwIfAborted();
            return result;
        },
        {
            timeout: settings.transactionTimeout,
            maxWait: settings.transactionMaxWait
        }
    );
    context.logger.info(
        { event: "course-containments.summary", ...summary },
        "Reconciliação de continências concluída"
    );
    return summary;
}
