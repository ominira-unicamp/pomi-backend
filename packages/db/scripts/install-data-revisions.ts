import { config } from "dotenv";
import { resolve } from "node:path";
import { createDatabaseClient } from "../src/PrismaClient.js";
import { initializeDataPublications } from "../src/dataPublications.js";
import { installDataRevisions } from "../src/dataRevisions.js";

config({ path: resolve(import.meta.dirname, "../../../.env"), quiet: true });
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL obrigatório");
const db = createDatabaseClient(process.env.DATABASE_URL);
try {
    await installDataRevisions(db);
    if (process.argv.includes("--new-epoch")) {
        if (process.env.POMI_REVISION_WRITERS_STOPPED !== "1")
            throw new Error("Pare os escritores antes de alterar o epoch");
        await initializeDataPublications(db, true);
    }
    console.log(
        JSON.stringify({
            installed: true,
            ...(await db.dataRevisionState.findUniqueOrThrow({
                where: { id: 1 }
            }))
        })
    );
} finally {
    await db.$disconnect();
}
