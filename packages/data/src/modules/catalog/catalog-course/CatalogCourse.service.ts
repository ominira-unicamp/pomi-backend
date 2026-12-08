import type {
    CatalogCourseFilter,
    CatalogCourseFilterName
} from "#/modules/catalog/catalog-course/CatalogCourse.contract.js";
import IO, {
    catalogCourseSort
} from "#/modules/catalog/catalog-course/CatalogCourse.contract.js";
import catalogCourseEntity from "#/modules/catalog/catalog-course/CatalogCourse.entity.js";
import {
    compileFilterWhere,
    compileSort,
    err,
    ok,
    prismaPaginationParams,
    prismaWhereFor,
    resolvePagination,
    resolveSort,
    ResourceNotFoundProblem,
    unpaginatedByDefault,
    type FilterWhereBuilder,
    type ResolvedPagination,
    type Result
} from "@pomi/api-core";
import { MyPrisma, type PrismaClient } from "@pomi/db";
import z from "zod";
import { listCatalogCoursesWithTextFilters } from "./CatalogCourse.query.js";
import { catalogCourseExtendedWhere } from "./CatalogCourse.where.js";

type CatalogCourse = z.infer<typeof IO.schema>;
type Query = z.infer<typeof IO.list.request>["query"];

const catalogCourseWhere = prismaWhereFor<MyPrisma.CatalogCourseWhereInput>();
const catalogCourseWhereDefinitions = {
    "catalogId": catalogCourseWhere.numberAt("catalogId"),
    "courseId": catalogCourseWhere.numberAt("courseId"),
    "courseCode": catalogCourseWhere.stringAt("course.code"),
    "unit.id": catalogCourseWhere.numberAt("course.unit.id"),
    "unit.code": catalogCourseWhere.stringAt("course.unit.code")
} satisfies Record<
    CatalogCourseFilterName,
    FilterWhereBuilder<MyPrisma.CatalogCourseWhereInput>
>;

export function catalogCourseFilterWhere(
    filter: CatalogCourseFilter | undefined
): MyPrisma.CatalogCourseWhereInput[] {
    const scalar = (filter ?? []).filter(
        (expression) => expression.path[0] !== "prerequisites"
    );
    return [
        ...scalar.flatMap((expression) =>
            expression.path.join(".") in catalogCourseWhereDefinitions
                ? compileFilterWhere<MyPrisma.CatalogCourseWhereInput>(
                      [expression],
                      catalogCourseWhereDefinitions,
                      "catalog course"
                  )
                : catalogCourseExtendedWhere([expression])
        ),
        ...catalogCourseExtendedWhere(
            (filter ?? []).filter(
                (expression) => expression.path[0] === "prerequisites"
            )
        )
    ];
}

export type CatalogCourseService = {
    list(query: Query): Promise<{
        items: CatalogCourse[];
        total: number;
        pagination: ResolvedPagination;
    }>;
    getById(
        id: number
    ): Promise<
        Result<CatalogCourse, ReturnType<typeof ResourceNotFoundProblem.create>>
    >;
};

const catalogCourseOrderBy = {
    catalogYear: (direction) => ({ catalog: { year: direction } }),
    code: (direction) => ({ course: { code: direction } }),
    name: (direction) => ({ name: direction }),
    credits: (direction) => ({ course: { credits: direction } }),
    id: (direction) => ({ id: direction })
} satisfies Record<
    "catalogYear" | "code" | "name" | "credits" | "id",
    (
        direction: "asc" | "desc"
    ) => MyPrisma.CatalogCourseOrderByWithRelationInput
>;

export function createCatalogCourseService({
    prisma
}: {
    prisma: PrismaClient;
}): CatalogCourseService {
    return {
        async list(query) {
            const pagination = resolvePagination(query, unpaginatedByDefault);
            if (
                (query.sort ?? []).some((term) => term.field === "credits") ||
                (query.filter ?? []).some(
                    (expression) =>
                        expression.operator === "contains" &&
                        ["name", "syllabus", "bibliography"].includes(
                            expression.path[0]
                        )
                )
            )
                return listCatalogCoursesWithTextFilters(prisma, query);
            return prisma.$transaction(
                async (tx) => {
                    const filterWhere = catalogCourseFilterWhere(query.filter);
                    const where: MyPrisma.CatalogCourseWhereInput =
                        filterWhere.length > 0 ? { AND: filterWhere } : {};
                    const total = await tx.catalogCourse.count({ where });
                    const courses = await tx.catalogCourse.findMany({
                        ...prismaPaginationParams(pagination),
                        ...catalogCourseEntity.selection,
                        where,
                        orderBy: compileSort(
                            resolveSort(query.sort, catalogCourseSort),
                            catalogCourseOrderBy
                        )
                    });
                    return {
                        items: courses.map(catalogCourseEntity.build),
                        total,
                        pagination
                    };
                },
                {
                    isolationLevel:
                        MyPrisma.TransactionIsolationLevel.RepeatableRead
                }
            );
        },
        async getById(id) {
            const course = await prisma.catalogCourse.findUnique({
                ...catalogCourseEntity.selection,
                where: { id }
            });
            return course
                ? ok(catalogCourseEntity.build(course))
                : err(
                      ResourceNotFoundProblem.create({
                          detail: "Catalog course not found"
                      })
                  );
        }
    };
}
