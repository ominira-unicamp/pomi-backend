import {
    resolvePagination,
    resolveSort,
    type Filter,
    type FilterExpression
} from "@pomi/api-core";
import { MyPrisma, type PrismaClient } from "@pomi/db";
import IO, {
    catalogCourseSort,
    type ListQueryParams
} from "./CatalogCourse.contract.js";
import catalogCourseEntity from "./CatalogCourse.entity.js";
import { courseWorkloadFields } from "./CatalogCourse.filters.js";
const sql = MyPrisma.sql;
const column = (value: string) => MyPrisma.raw(value);
const joinAnd = (conditions: MyPrisma.Sql[]) =>
    conditions.length
        ? sql`(${MyPrisma.join(conditions, " AND ")})`
        : sql`TRUE`;
const columns: Record<string, MyPrisma.Sql> = {
    "catalogId": column('lc."catalogId"'),
    "catalogYear": column('cat."year"'),
    "courseId": column('lc."courseId"'),
    "courseCode": column('c."code"'),
    "unit.id": column('c."unitId"'),
    "unit.code": column('u."code"'),
    "coordinatorId": column('lc."coordinatorId"'),
    "offeringPeriod": column('lc."offeringPeriod"::text'),
    "evaluation": column('lc."evaluation"::text'),
    "finalExam": column('lc."finalExam"'),
    "minimumAttendancePercent": column('lc."minimumAttendancePercent"'),
    "name": column('lc."name"'),
    "syllabus": column('lc."syllabus"'),
    "bibliography": column('lc."bibliography"'),
    ...Object.fromEntries(
        courseWorkloadFields.map((name) => [
            `workload.${name}`,
            column(`lc."${name}"`)
        ])
    )
};
function comparison(
    target: MyPrisma.Sql,
    expression: FilterExpression
): MyPrisma.Sql {
    const value = expression.values[0];
    const scalar =
        expression.operator === "isNull" ||
        expression.path.at(-1) === "finalExam"
            ? value === "true"
            : value;
    switch (expression.operator) {
        case "eq":
            return sql`${target} = ${scalar}`;
        case "ne":
            return sql`${target} <> ${scalar}`;
        case "in":
            return sql`${target} IN (${MyPrisma.join(expression.values)})`;
        case "notIn":
            return sql`${target} NOT IN (${MyPrisma.join(expression.values)})`;
        case "gt":
            return sql`${target} > ${value}`;
        case "gte":
            return sql`${target} >= ${value}`;
        case "lt":
            return sql`${target} < ${value}`;
        case "lte":
            return sql`${target} <= ${value}`;
        case "isNull":
            return scalar === true
                ? sql`${target} IS NULL`
                : sql`${target} IS NOT NULL`;
        case "contains": {
            const normalized = sql`public.unaccent(${String(value)})`;
            const escaped = sql`replace(replace(replace(${normalized}, chr(92), chr(92) || chr(92)), '%', chr(92) || '%'), '_', chr(92) || '_')`;
            return sql`public.unaccent(${target}) ILIKE ('%' || ${escaped} || '%') ESCAPE chr(92)`;
        }
    }
}

function prerequisitePredicate(expressions: Filter): MyPrisma.Sql {
    const course = expressions[0]?.path[3] === "course";
    const targets: Record<string, MyPrisma.Sql> = course
        ? {
              courseId: column('i."courseId"'),
              courseCode: column('pc."code"'),
              fulfillment: column('i."fulfillment"::text')
          }
        : {
              "type": column('i."specialRequirementType"::text'),
              "progressionCoefficient.value": column(
                  'i."specialRequirementValue"'
              )
          };
    const conditions = expressions.map((expression) => {
        const key = expression.path.slice(4).join(".");
        const target = targets[key];
        if (!target) throw new Error(`Unsupported prerequisite field: ${key}`);
        return comparison(target, expression);
    });
    conditions.push(
        course
            ? sql`i."fulfillment" IS NOT NULL AND i."specialRequirementType" IS NULL`
            : sql`i."fulfillment" IS NULL AND i."courseId" IS NULL AND i."specialRequirementType" IS NOT NULL`
    );
    const exists = sql`EXISTS (
        SELECT 1 FROM data."CatalogCoursePrerequisiteGroup" g
        JOIN data."CatalogCoursePrerequisiteItem" i ON i."groupId" = g."id"
        LEFT JOIN data."Course" pc ON pc."id" = i."courseId"
        WHERE g."catalogCourseId" = lc."id" AND ${joinAnd(conditions)}
    )`;
    return expressions[0]?.path[1] === "none" ? sql`NOT ${exists}` : exists;
}

export function catalogCourseSqlWhere(filter: Filter): MyPrisma.Sql {
    const conditions: MyPrisma.Sql[] = [];
    const predicates = new Map<string, Filter>();
    for (const expression of filter) {
        if (expression.path[0] === "prerequisites") {
            const key = expression.path.slice(0, 3).join(".");
            const group = predicates.get(key) ?? [];
            group.push(expression);
            predicates.set(key, group);
        } else if (expression.path[0] === "hasPrerequisites") {
            const exists = sql`EXISTS (SELECT 1 FROM data."CatalogCoursePrerequisiteGroup" g JOIN data."CatalogCoursePrerequisiteItem" i ON i."groupId" = g."id" WHERE g."catalogCourseId" = lc."id")`;
            conditions.push(
                expression.values[0] === "true" ? exists : sql`NOT ${exists}`
            );
        } else {
            const target = columns[expression.path.join(".")];
            if (!target) throw new Error("Unsupported catalog course filter");
            conditions.push(comparison(target, expression));
        }
    }
    conditions.push(...[...predicates.values()].map(prerequisitePredicate));
    return joinAnd(conditions);
}

export async function listCatalogCoursesWithTextFilters(
    prisma: PrismaClient,
    query: ListQueryParams
) {
    const pagination = resolvePagination(query, IO.list.meta.pagination);
    const where = catalogCourseSqlWhere(query.filter ?? []);
    const from = sql`FROM data."CatalogCourse" lc JOIN data."Catalog" cat ON cat."id" = lc."catalogId" JOIN data."Course" c ON c."id" = lc."courseId" LEFT JOIN data."Unit" u ON u."id" = c."unitId" WHERE ${where}`;
    const sortColumns: Record<string, MyPrisma.Sql> = {
        catalogYear: column('cat."year"'),
        code: column('c."code"'),
        name: column('lc."name"'),
        credits: column('COALESCE(lc."credits", c."credits")'),
        id: column('lc."id"')
    };
    const ordering = resolveSort(query.sort, catalogCourseSort).map(
        (term) =>
            sql`${sortColumns[term.field]} ${term.direction === "asc" ? sql`ASC` : sql`DESC`}`
    );
    const limit =
        pagination.mode === "all"
            ? sql``
            : sql`LIMIT ${pagination.take} OFFSET ${pagination.skip}`;
    return prisma.$transaction(
        async (tx) => {
            const [count] = await tx.$queryRaw<Array<{ total: bigint }>>(
                sql`SELECT count(*) AS total ${from}`
            );
            const ids = await tx.$queryRaw<Array<{ id: number }>>(
                sql`SELECT lc."id" ${from} ORDER BY ${MyPrisma.join(ordering)} ${limit}`
            );
            const records = ids.length
                ? await tx.catalogCourse.findMany({
                      ...catalogCourseEntity.selection,
                      where: { id: { in: ids.map((item) => item.id) } }
                  })
                : [];
            const byId = new Map(records.map((record) => [record.id, record]));
            return {
                total: Number(count.total),
                pagination,
                items: ids.map(({ id }) => {
                    const record = byId.get(id);
                    if (!record)
                        throw new Error(
                            "Catalog course disappeared during consistent read"
                        );
                    return catalogCourseEntity.build(record);
                })
            };
        },
        { isolationLevel: MyPrisma.TransactionIsolationLevel.RepeatableRead }
    );
}
