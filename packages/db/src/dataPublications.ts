import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "../prisma/generated/client.js";
import { dataRevisionHashSql } from "./dataRevisionHash.js";
import {
    dataRepresentationVersions,
    type DataRevisionResource
} from "./dataRevisions.js";

type Transaction = Prisma.TransactionClient;
export const dataHashSchemaVersion = 1;

async function observe(
    tx: Transaction,
    resource: DataRevisionResource,
    scopeId: number
) {
    const state = await tx.dataRevisionState.findUniqueOrThrow({
        where: { id: 1 }
    });
    const generation = await tx.dataResourceRevision.findUniqueOrThrow({
        where: { resource_scopeId: { resource, scopeId } }
    });
    const [content] = await tx.$queryRawUnsafe<Array<{ hash: string }>>(
        dataRevisionHashSql(resource),
        scopeId
    );
    return {
        datasetEpoch: state.datasetEpoch,
        generation: generation.revision,
        contentHash: content.hash,
        representationVersion: dataRepresentationVersions[resource],
        hashSchemaVersion: dataHashSchemaVersion
    };
}

async function blocked(
    tx: Pick<Transaction, "dataPublicationBatchScope">,
    resource: string,
    scopeId: number
) {
    return (
        (await tx.dataPublicationBatchScope.count({
            where: { resource, scopeId, batch: { finishedAt: null } }
        })) > 0
    );
}

async function save(
    tx: Transaction,
    resource: DataRevisionResource,
    scopeId: number,
    observation: Awaited<ReturnType<typeof observe>>
) {
    const previous = await tx.dataResourcePublicationHead.findUnique({
        where: { resource_scopeId: { resource, scopeId } }
    });
    if (
        previous?.datasetEpoch === observation.datasetEpoch &&
        previous.processedGeneration > observation.generation
    )
        return previous;
    const unchanged =
        previous?.datasetEpoch === observation.datasetEpoch &&
        previous.contentHash === observation.contentHash &&
        previous.representationVersion === observation.representationVersion &&
        previous.hashSchemaVersion === observation.hashSchemaVersion;
    if (unchanged)
        return tx.dataResourcePublicationHead.update({
            where: { resource_scopeId: { resource, scopeId } },
            data: { processedGeneration: observation.generation }
        });
    const revision =
        previous?.datasetEpoch === observation.datasetEpoch
            ? previous.revision + 1n
            : 1n;
    const publication = await tx.dataResourcePublication.create({
        data: {
            resource,
            scopeId,
            revision,
            datasetEpoch: observation.datasetEpoch,
            observedGeneration: observation.generation,
            contentHash: observation.contentHash,
            representationVersion: observation.representationVersion,
            hashSchemaVersion: observation.hashSchemaVersion
        }
    });
    const { observedGeneration, ...head } = publication;
    return tx.dataResourcePublicationHead.upsert({
        where: { resource_scopeId: { resource, scopeId } },
        create: { ...head, processedGeneration: observedGeneration },
        update: { ...head, processedGeneration: observedGeneration }
    });
}

export async function publishDataRevision(
    db: PrismaClient,
    resource: DataRevisionResource,
    scopeId: number
) {
    const observation = await db.$transaction(
        async (tx) => {
            await tx.$executeRawUnsafe("SET LOCAL statement_timeout='30s'");
            await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
            const state = await tx.dataRevisionState.findUniqueOrThrow({
                where: { id: 1 }
            });
            if (!state.publicationsInitialized)
                throw new Error("Publications not initialized");
            if (await blocked(tx, resource, scopeId))
                throw new Error(
                    `Publication blocked by active batch: ${resource}/${scopeId}`
                );
            return observe(tx, resource, scopeId);
        },
        { isolationLevel: "RepeatableRead", timeout: 35_000 }
    );
    return db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(708046,1)");
        const state = await tx.dataRevisionState.findUniqueOrThrow({
            where: { id: 1 }
        });
        if (state.datasetEpoch !== observation.datasetEpoch)
            throw new Error("Dataset epoch changed during publication");
        if (await blocked(tx, resource, scopeId))
            throw new Error(
                `Publication blocked by active batch: ${resource}/${scopeId}`
            );
        return save(tx, resource, scopeId, observation);
    });
}

export async function initializeDataPublications(
    db: PrismaClient,
    newEpoch = false
) {
    return db.$transaction(
        async (tx) => {
            await tx.$executeRawUnsafe(
                "SELECT pg_advisory_xact_lock(708046,1)"
            );
            const state = await tx.dataRevisionState.findUniqueOrThrow({
                where: { id: 1 }
            });
            if (state.publicationsInitialized && !newEpoch) return state;
            if (
                await tx.dataPublicationBatch.count({
                    where: { finishedAt: null }
                })
            )
                throw new Error(
                    "Active publication batches prevent initialization"
                );
            await tx.dataRevisionState.update({
                where: { id: 1 },
                data: { datasetEpoch: randomUUID() }
            });
            for (const item of await tx.dataResourceRevision.findMany({
                orderBy: [{ resource: "asc" }, { scopeId: "asc" }]
            })) {
                await save(
                    tx,
                    item.resource as DataRevisionResource,
                    item.scopeId,
                    await observe(
                        tx,
                        item.resource as DataRevisionResource,
                        item.scopeId
                    )
                );
            }
            return tx.dataRevisionState.update({
                where: { id: 1 },
                data: { publicationsInitialized: true }
            });
        },
        { timeout: 300_000, maxWait: 10_000 }
    );
}

export async function publishPendingDataRevisions(
    db: PrismaClient,
    selection?: { resource: DataRevisionResource; scopeId: number }
) {
    const generations = await db.dataResourceRevision.findMany({
        where: selection
    });
    const results = [];
    for (const item of generations) {
        const head = await db.dataResourcePublicationHead.findUnique({
            where: {
                resource_scopeId: {
                    resource: item.resource,
                    scopeId: item.scopeId
                }
            }
        });
        if (
            head &&
            head.processedGeneration === item.revision &&
            head.representationVersion ===
                dataRepresentationVersions[
                    item.resource as DataRevisionResource
                ] &&
            head.hashSchemaVersion === dataHashSchemaVersion
        )
            continue;
        results.push(
            await publishDataRevision(
                db,
                item.resource as DataRevisionResource,
                item.scopeId
            )
        );
    }
    return results;
}

export async function ensureDataPublicationBatch(
    db: PrismaClient,
    jobId?: string
) {
    if (!jobId) return db.dataPublicationBatch.create({ data: {} });
    const ancestors = await db.$queryRaw<
        Array<{ id: string }>
    >`WITH RECURSIVE ancestors AS (SELECT id,"parentJobId",0 AS depth FROM app."JobRequest" WHERE id=${jobId}::text UNION ALL SELECT j.id,j."parentJobId",a.depth+1 FROM app."JobRequest" j JOIN ancestors a ON j.id=a."parentJobId") SELECT id FROM ancestors ORDER BY depth DESC LIMIT 1`;
    if (!ancestors[0]) throw new Error(`Unknown injection job: ${jobId}`);
    const rootJobId = ancestors[0].id;
    return db.dataPublicationBatch.upsert({
        where: { rootJobId },
        create: { rootJobId },
        update: { finishedAt: null, publicationCompletedAt: null }
    });
}

export async function finishDirectDataPublicationBatch(
    db: PrismaClient,
    batchId: string
) {
    await db.dataPublicationBatch.update({
        where: { id: batchId },
        data: { finishedAt: new Date() }
    });
    const result = await reconcileDataPublicationBatches(db);
    if (result.failedScopes.length)
        throw new Error(
            "Publication failed; committed data and pending scopes were preserved"
        );
}

export async function reconcileDataPublicationBatches(db: PrismaClient) {
    await db.$executeRawUnsafe(
        `UPDATE app."DataPublicationBatch" b SET "finishedAt"=now() WHERE b."finishedAt" IS NULL AND b."rootJobId" IS NOT NULL AND NOT EXISTS (WITH RECURSIVE jobs AS (SELECT id,status FROM app."JobRequest" WHERE id=b."rootJobId"::text UNION ALL SELECT j.id,j.status FROM app."JobRequest" j JOIN jobs p ON j."parentJobId"=p.id) SELECT 1 FROM jobs WHERE status IN ('QUEUED','RUNNING'))`
    );
    const batches = await db.dataPublicationBatch.findMany({
        where: { finishedAt: { not: null }, publicationCompletedAt: null },
        include: { scopes: true }
    });
    let hashedScopes = 0;
    let completedBatches = 0;
    const handled = new Set<string>();
    const failures = new Map<
        string,
        { resource: string; scopeId: number; message: string }
    >();
    for (const batch of batches) {
        let complete = true;
        for (const scope of batch.scopes) {
            const key = `${scope.resource}:${scope.scopeId}`;
            if (await blocked(db, scope.resource, scope.scopeId)) {
                complete = false;
                continue;
            }
            if (failures.has(key)) {
                complete = false;
                continue;
            }
            if (!handled.has(key)) {
                try {
                    const publications = await publishPendingDataRevisions(db, {
                        resource: scope.resource as DataRevisionResource,
                        scopeId: scope.scopeId
                    });
                    hashedScopes += publications.length;
                    handled.add(key);
                } catch (error) {
                    complete = false;
                    failures.set(key, {
                        resource: scope.resource,
                        scopeId: scope.scopeId,
                        message:
                            error instanceof Error
                                ? error.message
                                : String(error)
                    });
                }
            }
        }
        if (complete) {
            completedBatches += 1;
            await db.dataPublicationBatch.update({
                where: { id: batch.id },
                data: { publicationCompletedAt: new Date() }
            });
        }
    }
    return {
        pendingBatches: batches.length - completedBatches,
        completedBatches,
        hashedScopes,
        failedScopes: [...failures.values()]
    };
}

export async function recoverDataPublicationBatch(
    db: PrismaClient,
    batchId: string
) {
    const batch = await db.dataPublicationBatch.findUniqueOrThrow({
        where: { id: batchId }
    });
    if (batch.rootJobId) {
        await db.$executeRaw`WITH RECURSIVE jobs AS (SELECT id FROM app."JobRequest" WHERE id=${batch.rootJobId}::text UNION ALL SELECT j.id FROM app."JobRequest" j JOIN jobs p ON j."parentJobId"=p.id) UPDATE app."JobRequest" SET status='FAILED',"finishedAt"=now(),"errorMessage"='Administratively interrupted for publication recovery' WHERE id IN (SELECT id FROM jobs) AND status IN ('QUEUED','RUNNING')`;
    }
    await db.dataPublicationBatch.update({
        where: { id: batchId },
        data: { finishedAt: new Date(), recoveredAt: new Date() }
    });
    await reconcileDataPublicationBatches(db);
    return db.dataPublicationBatch.findUniqueOrThrow({
        where: { id: batchId }
    });
}
