import type { Prisma } from "@pomi/db";
import { createHash } from "node:crypto";

const tables = [
    "Catalog",
    "Course",
    "Coordinator",
    "CatalogCourse",
    "CatalogCoursePrerequisiteGroup",
    "CatalogCoursePrerequisiteItem"
] as const;

export function catalogInputSha256(value: unknown) {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function lockCatalogState(transaction: Prisma.TransactionClient) {
    await transaction.$executeRawUnsafe(
        `LOCK TABLE ${tables.map((table) => `data."${table}"`).join(", ")} IN SHARE ROW EXCLUSIVE MODE`
    );
    const hashes = [];
    const stateQueries = [
        [
            "Catalog",
            `SELECT md5(COALESCE(string_agg(md5((to_jsonb(t) - 'id')::text), ',' ORDER BY t."year"), '')) AS hash FROM data."Catalog" t`
        ],
        [
            "Course",
            `SELECT md5(COALESCE(string_agg(md5((to_jsonb(t) - 'id')::text), ',' ORDER BY t."code"), '')) AS hash FROM data."Course" t`
        ],
        [
            "Coordinator",
            `SELECT md5(COALESCE(string_agg(md5((to_jsonb(t) - 'id')::text), ',' ORDER BY t."name"), '')) AS hash FROM data."Coordinator" t`
        ],
        [
            "CatalogCourse",
            `
                SELECT md5(COALESCE(string_agg(
                    md5(((
                        to_jsonb(catalog_course)
                        - 'id' - 'catalogId' - 'courseId' - 'coordinatorId'
                    ) || jsonb_build_object(
                        'catalogYear', catalog."year",
                        'courseCode', course."code",
                        'coordinatorName', coordinator."name"
                    ))::text),
                    ',' ORDER BY catalog."year", course."code"
                ), '')) AS hash
                FROM data."CatalogCourse" AS catalog_course
                JOIN data."Catalog" AS catalog
                    ON catalog."id" = catalog_course."catalogId"
                JOIN data."Course" AS course
                    ON course."id" = catalog_course."courseId"
                LEFT JOIN data."Coordinator" AS coordinator
                    ON coordinator."id" = catalog_course."coordinatorId"
            `
        ]
    ] as const;
    for (const [table, query] of stateQueries) {
        const [row] =
            await transaction.$queryRawUnsafe<Array<{ hash: string }>>(query);
        hashes.push([table, row.hash]);
    }
    const [prerequisites] = await transaction.$queryRawUnsafe<
        Array<{ hash: string }>
    >(`
        WITH groups AS (
            SELECT
                catalog."year" AS catalog_year,
                owner."code" AS course_code,
                COALESCE(
                    jsonb_agg(jsonb_build_object(
                        'courseCode', prerequisite."code",
                        'fulfillment', item."fulfillment",
                        'specialRequirementType', item."specialRequirementType",
                        'specialRequirementValue', item."specialRequirementValue"
                    ) ORDER BY
                        prerequisite."code" NULLS FIRST,
                        item."fulfillment" NULLS FIRST,
                        item."specialRequirementType" NULLS FIRST,
                        item."specialRequirementValue" NULLS FIRST
                    ) FILTER (WHERE item."id" IS NOT NULL),
                    '[]'::jsonb
                ) AS items
            FROM data."CatalogCoursePrerequisiteGroup" AS group_row
            JOIN data."CatalogCourse" AS catalog_course
                ON catalog_course."id" = group_row."catalogCourseId"
            JOIN data."Catalog" AS catalog
                ON catalog."id" = catalog_course."catalogId"
            JOIN data."Course" AS owner
                ON owner."id" = catalog_course."courseId"
            LEFT JOIN data."CatalogCoursePrerequisiteItem" AS item
                ON item."groupId" = group_row."id"
            LEFT JOIN data."Course" AS prerequisite
                ON prerequisite."id" = item."courseId"
            GROUP BY catalog."year", owner."code", group_row."id"
        ), courses AS (
            SELECT
                catalog_year,
                course_code,
                jsonb_agg(items ORDER BY items::text) AS groups
            FROM groups
            GROUP BY catalog_year, course_code
        )
        SELECT md5(COALESCE(
            string_agg(
                md5(jsonb_build_object(
                    'year', catalog_year,
                    'courseCode', course_code,
                    'groups', groups
                )::text),
                ',' ORDER BY catalog_year, course_code
            ),
            ''
        )) AS hash
        FROM courses
    `);
    hashes.push(["CatalogCoursePrerequisites", prerequisites.hash]);
    return catalogInputSha256(hashes);
}

export function assertCatalogPreview(
    preview: {
        outcome: string;
        dryRun: boolean;
        inputSha256?: string;
        databaseBeforeSha256?: string;
        databaseAfterSha256?: string;
    },
    inputSha256: string,
    databaseBeforeSha256: string
) {
    if (
        preview.outcome !== "preview" ||
        !preview.dryRun ||
        preview.inputSha256 !== inputSha256 ||
        preview.databaseBeforeSha256 !== databaseBeforeSha256
    )
        throw new Error(
            "Preview inválido ou desatualizado: fonte ou banco mudou; gere outro preview"
        );
}
