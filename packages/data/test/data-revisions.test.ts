import {
    dataRevisionsQuery,
    dataRevisionsSchema
} from "#/modules/data-revisions/DataRevisions.contract.js";
import { getDataRevisions } from "#/modules/data-revisions/DataRevisions.service.js";
import { generateDataOpenApiDocument } from "#/OpenApi.js";
import type { PrismaClient } from "@pomi/db";
import assert from "node:assert/strict";
import test from "node:test";

test("data revisions expose a public, generated GET contract", () => {
    const doc = generateDataOpenApiDocument();
    const operation = doc.paths["/data-revisions"]?.get;
    assert.ok(operation);
    assert.equal(operation.operationId, "getDataRevisions");
    assert.equal(operation["x-pomi-sdk"].resource, "dataRevisions");
});
test("revision selectors preserve indexed arrays and reject unsafe scopes", () => {
    assert.deepEqual(
        dataRevisionsQuery.parse({
            resources: ["catalog-programs"],
            catalogIds: ["35"]
        }),
        { resources: ["catalog-programs"], catalogIds: [35] }
    );
    assert.deepEqual(
        dataRevisionsQuery.parse({
            resources: "catalog-programs",
            catalogIds: "35"
        }),
        { resources: ["catalog-programs"], catalogIds: [35] }
    );
    assert.equal(
        dataRevisionsQuery.safeParse({ catalogIds: [-1] }).success,
        false
    );
    assert.equal(
        dataRevisionsQuery.safeParse({ resources: ["personal"] }).success,
        false
    );
    assert.equal(
        dataRevisionsQuery.safeParse({ catalogIds: Array(101).fill(1) })
            .success,
        false
    );
});
test("scopes distinguish deletion and revisions larger than JS integer precision", () => {
    const payload = {
        schemaVersion: 2,
        datasetEpoch: "e7c6bd62-49e1-43dc-88cc-d74831377b83",
        resources: [
            {
                resource: "catalog-programs",
                representationVersion: "1",
                scopes: [
                    {
                        type: "catalog",
                        catalogId: 35,
                        exists: true,
                        revision: "9007199254740993",
                        contentHash: "a".repeat(64),
                        hashSchemaVersion: 1
                    },
                    {
                        type: "catalog",
                        catalogId: 36,
                        exists: false,
                        revision: null,
                        contentHash: null,
                        hashSchemaVersion: null
                    }
                ]
            }
        ]
    };
    assert.equal(dataRevisionsSchema.safeParse(payload).success, true);
});

test("courses use a global revision while classes select study periods", async () => {
    const selections: unknown[] = [];
    const tx = {
        dataRevisionState: {
            findUniqueOrThrow: async () => ({
                datasetEpoch: "e7c6bd62-49e1-43dc-88cc-d74831377b83",
                publicationsInitialized: true
            })
        },
        dataResourcePublicationHead: {
            findMany: async (input: unknown) => {
                selections.push(input);
                return [
                    {
                        resource: "courses",
                        scopeId: 0,
                        revision: 99n,
                        contentHash: "a".repeat(64),
                        hashSchemaVersion: 1,
                        representationVersion: "1"
                    },
                    {
                        resource: "classes",
                        scopeId: 42,
                        revision: 7n,
                        contentHash: "a".repeat(64),
                        hashSchemaVersion: 1,
                        representationVersion: "1"
                    }
                ];
            }
        },
        catalog: { findMany: async () => [{ id: 35 }] },
        studyPeriod: { findMany: async () => [{ id: 42 }] }
    };
    const prisma = {
        $transaction: async (callback: (value: typeof tx) => unknown) =>
            callback(tx)
    } as unknown as PrismaClient;
    const result = await getDataRevisions(prisma, {
        resources: ["courses", "classes"],
        catalogIds: [35],
        studyPeriodIds: [42, 43]
    });
    assert.deepEqual(
        result.resources.find((r) => r.resource === "courses")?.scopes,
        [
            {
                type: "global",
                exists: true,
                revision: "99",
                contentHash: "a".repeat(64),
                hashSchemaVersion: 1
            }
        ]
    );
    assert.deepEqual(
        result.resources.find((r) => r.resource === "classes")?.scopes,
        [
            {
                type: "study-period",
                studyPeriodId: 42,
                exists: true,
                revision: "7",
                contentHash: "a".repeat(64),
                hashSchemaVersion: 1
            },
            {
                type: "study-period",
                studyPeriodId: 43,
                exists: false,
                revision: null,
                contentHash: null,
                hashSchemaVersion: null
            }
        ]
    );
    assert.equal(dataRevisionsSchema.safeParse(result).success, true);
    assert.deepEqual(selections[0], {
        where: {
            datasetEpoch: "e7c6bd62-49e1-43dc-88cc-d74831377b83",
            OR: [
                { resource: "classes", scopeId: { in: [42, 43] } },
                { resource: "courses", scopeId: { in: [0] } }
            ]
        },
        orderBy: [{ resource: "asc" }, { scopeId: "asc" }]
    });
    assert.equal(
        dataRevisionsQuery.safeParse({
            resources: [
                "courses",
                "classes",
                "class-schedules",
                "catalog-courses",
                "catalog-programs"
            ]
        }).success,
        true
    );
    assert.equal(
        dataRevisionsQuery.safeParse({ resources: Array(6).fill("courses") })
            .success,
        false
    );
});

test("public manifest contract remains version two without acquisition metadata", () => {
    const doc = generateDataOpenApiDocument();
    const schema = doc.components?.schemas?.DataRevisions;
    assert.ok(schema);
    const serialized = JSON.stringify(schema);
    for (const field of [
        "generation",
        "publicationPending",
        "acquisitionGeneration"
    ])
        assert.equal(serialized.includes(`"${field}"`), false);
    const payload = {
        schemaVersion: 2,
        datasetEpoch: "e7c6bd62-49e1-43dc-88cc-d74831377b83",
        resources: [
            {
                resource: "courses",
                representationVersion: "1",
                scopes: [
                    {
                        type: "global",
                        exists: true,
                        revision: "1",
                        contentHash: "a".repeat(64),
                        hashSchemaVersion: 1
                    }
                ]
            }
        ]
    };
    assert.equal(dataRevisionsSchema.safeParse(payload).success, true);
    assert.equal(
        dataRevisionsSchema.safeParse({ ...payload, schemaVersion: 3 }).success,
        false
    );
    for (const field of ["generation", "publicationPending"])
        assert.equal(
            dataRevisionsSchema.safeParse({
                ...payload,
                resources: [
                    {
                        ...payload.resources[0],
                        scopes: [
                            { ...payload.resources[0].scopes[0], [field]: "1" }
                        ]
                    }
                ]
            }).success,
            false
        );
    assert.equal(
        dataRevisionsSchema.safeParse({
            ...payload,
            resources: [{ ...payload.resources[0], acquisitionGeneration: "1" }]
        }).success,
        false
    );
});
