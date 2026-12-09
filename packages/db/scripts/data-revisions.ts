import { config } from "dotenv";
import { resolve } from "node:path";
import { createDatabaseClient } from "../src/PrismaClient.js";
import {
    initializeDataPublications,
    publishDataRevision,
    publishPendingDataRevisions,
    recoverDataPublicationBatch
} from "../src/dataPublications.js";
import { verifyDataRevision } from "../src/dataRevisionHash.js";
import {
    dataRevisionResources,
    type DataRevisionResource
} from "../src/dataRevisions.js";

config({ path: resolve(import.meta.dirname, "../../../.env"), quiet: true });
const [action, resource, scope] = process.argv.slice(2);
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL obrigatório");
const db = createDatabaseClient(process.env.DATABASE_URL);
try {
    let result: unknown;
    if (action === "initialize") {
        if (process.env.POMI_REVISION_WRITERS_STOPPED !== "1")
            throw new Error(
                "Pare os escritores e defina POMI_REVISION_WRITERS_STOPPED=1"
            );
        result = await initializeDataPublications(
            db,
            process.argv.includes("--new-epoch")
        );
    } else if (action === "status") {
        const generations = await db.dataResourceRevision.findMany();
        const publications = await db.dataResourcePublicationHead.findMany();
        result = {
            batches: await db.dataPublicationBatch.findMany({
                where: { publicationCompletedAt: null },
                include: { scopes: true }
            }),
            pending: generations.filter(
                (item) =>
                    !publications.some(
                        (p) =>
                            p.resource === item.resource &&
                            p.scopeId === item.scopeId &&
                            p.processedGeneration === item.revision
                    )
            )
        };
    } else if (action === "recover-batch") {
        if (process.env.POMI_REVISION_WRITERS_STOPPED !== "1")
            throw new Error("Pare os workers antes de recuperar um lote");
        result = await recoverDataPublicationBatch(db, resource);
    } else {
        const scopeId = Number(scope);
        const all = action === "publish" && resource === "all";
        if (
            !all &&
            (!dataRevisionResources.includes(
                resource as DataRevisionResource
            ) ||
                !Number.isSafeInteger(scopeId) ||
                (resource === "courses" ? scopeId !== 0 : scopeId <= 0))
        )
            throw new Error("Recurso ou escopo inválido");
        if (action === "publish")
            result = await publishPendingDataRevisions(
                db,
                all
                    ? undefined
                    : { resource: resource as DataRevisionResource, scopeId }
            );
        else if (action === "verify" || action === "reconcile") {
            result = await verifyDataRevision(
                db,
                resource as DataRevisionResource,
                scopeId
            );
            const verification = result as Awaited<
                ReturnType<typeof verifyDataRevision>
            >;
            if (action === "reconcile") {
                if (verification.result !== "DIVERGENCE")
                    throw new Error(
                        "Reconciliação exige divergência registrada"
                    );
                result = await publishDataRevision(
                    db,
                    resource as DataRevisionResource,
                    scopeId
                );
            } else if (verification.result === "DIVERGENCE")
                process.exitCode = 2;
        } else
            throw new Error(
                "Uso: data-revisions <initialize|publish|verify|reconcile|recover-batch> [recurso|all|batchId] [scopeId]"
            );
    }
    console.log(
        JSON.stringify(result, (_, value) =>
            typeof value === "bigint" ? value.toString() : value
        )
    );
} finally {
    await db.$disconnect();
}
