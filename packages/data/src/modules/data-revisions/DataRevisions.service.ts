import {
    dataRepresentationVersions,
    dataRevisionResources,
    type PrismaClient
} from "@pomi/db";
import type z from "zod";
import type {
    dataRevisionsQuery,
    dataRevisionsSchema
} from "./DataRevisions.contract.js";

export async function getDataRevisions(
    prisma: PrismaClient,
    input: z.infer<typeof dataRevisionsQuery>
): Promise<z.infer<typeof dataRevisionsSchema>> {
    return prisma.$transaction(
        async (tx) => {
            const state = await tx.dataRevisionState.findUniqueOrThrow({
                where: { id: 1 }
            });
            if (!state.publicationsInitialized)
                throw new Error("Data publications not initialized");
            const resources = [
                ...new Set(input.resources ?? dataRevisionResources)
            ].sort();
            const revisions = await tx.dataResourcePublicationHead.findMany({
                where: {
                    datasetEpoch: state.datasetEpoch,
                    OR: resources.map((resource) => {
                        const ids =
                            resource === "courses"
                                ? [0]
                                : resource === "class-schedules" ||
                                    resource === "classes"
                                  ? input.studyPeriodIds
                                  : input.catalogIds;
                        return {
                            resource,
                            ...(ids ? { scopeId: { in: ids } } : {})
                        };
                    })
                },
                orderBy: [{ resource: "asc" }, { scopeId: "asc" }]
            });
            const [catalogs, periods] = await Promise.all([
                tx.catalog.findMany({
                    select: { id: true },
                    where: input.catalogIds
                        ? { id: { in: input.catalogIds } }
                        : {}
                }),
                tx.studyPeriod.findMany({
                    select: { id: true },
                    where: input.studyPeriodIds
                        ? { id: { in: input.studyPeriodIds } }
                        : {}
                })
            ]);
            return {
                schemaVersion: 2,
                datasetEpoch: state.datasetEpoch,
                resources: resources.map((resource) => {
                    if (resource === "courses") {
                        const publication = revisions.find(
                            (r) => r.resource === resource && r.scopeId === 0
                        );
                        if (!publication)
                            throw new Error(
                                "Publication not initialized: courses/global"
                            );
                        if (
                            publication.representationVersion !==
                            dataRepresentationVersions[resource]
                        )
                            throw new Error(
                                "Representation publication pending: courses/global"
                            );
                        return {
                            resource,
                            representationVersion:
                                publication.representationVersion,
                            scopes: [
                                {
                                    type: "global" as const,
                                    exists: true as const,
                                    revision: publication.revision.toString(),
                                    contentHash: publication.contentHash,
                                    hashSchemaVersion: 1 as const
                                }
                            ]
                        };
                    }
                    const period =
                        resource === "class-schedules" ||
                        resource === "classes";
                    const existing = new Set(
                        (period ? periods : catalogs).map((x) => x.id)
                    );
                    const requested = period
                        ? input.studyPeriodIds
                        : input.catalogIds;
                    const ids = [...new Set(requested ?? [...existing])].sort(
                        (a, b) => a - b
                    );
                    return {
                        resource,
                        representationVersion:
                            dataRepresentationVersions[resource],
                        scopes: ids.map((id) => {
                            const exists = existing.has(id);
                            const publication = revisions.find(
                                (r) =>
                                    r.resource === resource && r.scopeId === id
                            );
                            if (exists && !publication)
                                throw new Error(
                                    `Publication not initialized: ${resource}/${id}`
                                );
                            if (
                                publication &&
                                publication.representationVersion !==
                                    dataRepresentationVersions[resource]
                            )
                                throw new Error(
                                    `Representation publication pending: ${resource}/${id}`
                                );
                            const published = {
                                revision: exists
                                    ? publication!.revision.toString()
                                    : null,
                                contentHash: exists
                                    ? publication!.contentHash
                                    : null,
                                hashSchemaVersion: exists ? (1 as const) : null
                            };
                            return period
                                ? {
                                      type: "study-period" as const,
                                      studyPeriodId: id,
                                      exists,
                                      ...published
                                  }
                                : {
                                      type: "catalog" as const,
                                      catalogId: id,
                                      exists,
                                      ...published
                                  };
                        })
                    };
                })
            };
        },
        { isolationLevel: "RepeatableRead" }
    );
}
