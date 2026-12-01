import { policies } from "#/auth.js";
import { defineEndpoint, pathSeg, request, responses } from "@pomi/api-core";
import z from "zod";

const resource = z.enum([
    "catalog-courses",
    "catalog-programs",
    "class-schedules",
    "courses",
    "classes"
]);
const scope = z.discriminatedUnion("type", [
    z
        .object({
            type: z.literal("global"),
            revision: z.string(),
            contentHash: z.string().regex(/^[a-f0-9]{64}$/),
            hashSchemaVersion: z.literal(1),
            exists: z.literal(true)
        })
        .strict(),
    z
        .object({
            type: z.literal("catalog"),
            catalogId: z.number().int(),
            revision: z.string().nullable(),
            contentHash: z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .nullable(),
            hashSchemaVersion: z.literal(1).nullable(),
            exists: z.boolean()
        })
        .strict(),
    z
        .object({
            type: z.literal("study-period"),
            studyPeriodId: z.number().int(),
            revision: z.string().nullable(),
            contentHash: z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .nullable(),
            hashSchemaVersion: z.literal(1).nullable(),
            exists: z.boolean()
        })
        .strict()
]);
const selector = <T extends z.ZodType>(item: T, maximum: number) =>
    z.preprocess(
        (value) => (typeof value === "string" ? [value] : value),
        z.array(item).min(1).max(maximum)
    );
export const dataRevisionsQuery = z
    .object({
        resources: selector(resource, 5).optional(),
        catalogIds: selector(
            z.coerce.number().int().positive(),
            100
        ).optional(),
        studyPeriodIds: selector(
            z.coerce.number().int().positive(),
            100
        ).optional()
    })
    .strict();
export const dataRevisionsSchema = z
    .object({
        schemaVersion: z.literal(2),
        datasetEpoch: z.string().uuid(),
        resources: z.array(
            z
                .object({
                    resource,
                    representationVersion: z.string(),
                    scopes: z.array(scope)
                })
                .strict()
        )
    })
    .strict()
    .openapi("DataRevisions", {
        "x-pomi-schema": { kind: "projection", publicName: "DataRevisions" }
    });

const get = defineEndpoint({
    meta: {
        method: "get",
        path: [pathSeg.literal("data-revisions")],
        tags: ["data-revisions"],
        operationId: "getDataRevisions",
        summary: "Get current public resource revisions",
        authorization: policies.public,
        sdk: { resource: "dataRevisions", method: "get", action: "get" }
    },
    request: request({ query: dataRevisionsQuery }),
    response: responses()
        .ok(dataRevisionsSchema, "Current data revisions")
        .build()
});
export default { get };
