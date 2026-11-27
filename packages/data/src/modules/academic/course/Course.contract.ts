import { OutputBuilder } from "#/BuildHandler.js";
import { policies } from "#/auth.js";
import catalogCourseIO from "#/modules/catalog/catalog-course/CatalogCourse.contract.js";
import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import {
    createPaginationQuerySchema,
    defineResource,
    defineSort,
    getPaginatedSchema,
    pathParam,
    pathSeg,
    resourceSortSchema,
    serializeQueryParams,
    type Filter,
    type FilterValue,
    type PaginationPolicy
} from "@pomi/api-core";
import z from "zod";
import {
    courseFilterSchema,
    type LegacyCourseFilterName
} from "./Course.filters.js";

extendZodWithOpenApi(z);

export const coursePaths = {
    list: (query: ListQueryParams = {}) => {
        const search = serializeQueryParams(
            query as unknown as Record<string, unknown>
        );
        return `/courses${search ? `?${search}` : ""}`;
    },
    entity: (id: number) => `/courses/${id}`
};

const courses = defineResource({
    collectionPath: [pathSeg.literal("courses")],
    memberParameter: "id",
    tag: "courses",
    operationName: "Courses",
    sdk: {
        resource: "courses",
        pathParameters: { id: "courseId" }
    }
});

const containmentMember = z
    .object({
        courseId: z.number().int().positive(),
        prerequisiteOnly: z.boolean().openapi({
            description:
                "Indica relação restrita ao cumprimento de pré-requisitos. Ausência dessa restrição não comprova equivalência acadêmica."
        })
    })
    .strict()
    .openapi("CourseContainmentMember", {
        "x-pomi-schema": {
            kind: "value-object",
            publicName: "CourseContainmentMember"
        }
    });

const containmentAlternative = z
    .object({
        all: z.array(containmentMember).min(1)
    })
    .strict()
    .openapi("CourseContainmentAlternative", {
        "x-pomi-schema": {
            kind: "value-object",
            publicName: "CourseContainmentAlternative"
        }
    });

const courseEntity = z
    .object({
        id: z.number().int().openapi({
            description: "Identificador estável da disciplina no POMI.",
            example: 732
        }),
        code: z.string().min(1).openapi({
            description: "Código institucional da disciplina.",
            example: "MC732"
        }),
        name: z.string().min(1).openapi({
            description: "Nome normalizado da disciplina.",
            example: "Programação Concorrente"
        }),
        credits: z.number().int().min(0).openapi({
            description: "Quantidade de créditos acadêmicos.",
            example: 4
        }),
        prefix: z.string().min(1).openapi({
            description: "Prefixo alfabético extraído do código.",
            example: "MC"
        }),
        unitId: z.number().int().nullable().openapi({
            description:
                "Identificador da unidade responsável, quando conhecida.",
            example: 1
        }),
        unitCode: z.string().min(1).nullable().openapi({
            description: "Sigla da unidade responsável, quando conhecida.",
            example: "IC"
        }),
        containedIn: z.array(containmentAlternative).openapi({
            description:
                "Alternativas de conjuntos de disciplinas que contêm o conteúdo da disciplina consultada. Basta uma alternativa (OU), cujos membros são considerados conjuntamente (E). A ordem não tem significado acadêmico. Lista vazia indica ausência de continência cadastrada; não comprova ausência na fonte nem vigência para um catálogo específico."
        }),
        latestCatalogCourse: z
            .object(catalogCourseIO.schema.shape)
            .strict()
            .nullable()
            .openapi({
                description:
                    "Representação da disciplina no catálogo de maior ano associado a ela, ou null quando não há catálogo associado. Independe do filtro catalogYear e não indica vigência ou oferta atual."
            })
    })
    .strict()
    .openapi("CourseEntity", {
        "x-pomi-schema": {
            kind: "entity",
            publicName: "Course",
            identityFields: ["id"]
        }
    });

export type CourseFilterValue = FilterValue;
export type CourseFilter = Filter;

export type CourseFilterName = LegacyCourseFilterName;
const courseFilter = courseFilterSchema;

export const courseSort = defineSort({
    resourceName: "courses",
    sortableFields: ["code", "name", "credits", "unitCode"] as const,
    defaultSort: [{ field: "code", direction: "asc" }] as const,
    tieBreakers: [{ field: "id", direction: "asc" }] as const
});

export const coursePagination = {
    defaultMode: "all",
    defaultPageSize: 20,
    maxPageSize: 1000,
    allowAll: true
} satisfies PaginationPolicy;

const PageCoursesSchema = getPaginatedSchema(courseEntity).openapi(
    "PageCourses",
    {
        "x-pomi-schema": {
            kind: "page",
            publicName: "PageCourses"
        }
    }
);

const listCourseQuery = createPaginationQuerySchema(coursePagination, {
    filter: courseFilter.optional(),
    sort: resourceSortSchema(courseSort).optional()
})
    .strict()
    .openapi("ListCoursesQuery", {
        "x-pomi-schema": { kind: "input", publicName: "ListCoursesQuery" }
    });

const get = courses.get({
    authorization: policies.public,
    operationId: "getCourses",
    summary: "Consultar disciplina",
    description:
        "Retorna a identidade normalizada de uma disciplina pelo identificador POMI.",
    request: z.object({
        path: z.object({ id: pathParam.integer() }).strict()
    }),
    response: new OutputBuilder()
        .ok(courseEntity, "Course retrieved successfully")
        .notFound()
        .build()
});

const list = courses.list({
    authorization: policies.public,
    operationId: "listCourses",
    summary: "Listar disciplinas",
    description:
        "Lista identidades normalizadas de disciplinas com filtros, ordenação e paginação.",
    item: courseEntity,
    pagination: coursePagination,
    request: z.object({ query: listCourseQuery }),
    response: new OutputBuilder()
        .ok(PageCoursesSchema, "List of courses retrieved successfully")
        .build()
});

export type ListQueryParams = z.infer<typeof list.request.shape.query>;

export default {
    schema: courseEntity,
    get,
    list
};
