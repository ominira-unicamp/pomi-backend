import { config } from "dotenv";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

config({ path: new URL("../.env", import.meta.url), quiet: true });
const hash = process.env.POMI_GUIDE_MIGRATION_SHA256;
if (
    !/^[a-f0-9]{64}$/.test(hash ?? "") ||
    process.env.POMI_GUIDE_WRITERS_STOPPED !== "1"
) {
    throw new Error(
        "Require an approved POMI_GUIDE_MIGRATION_SHA256 and POMI_GUIDE_WRITERS_STOPPED=1 after stopping writers."
    );
}
const connection = new URL(process.env.DATABASE_URL);
const options = `-c pomi.guide_migration_hash=${hash} -c pomi.guide_writers_stopped=1`;
connection.searchParams.set(
    "options",
    `${connection.searchParams.get("options") ?? ""} ${options}`.trim()
);
const result = spawnSync(
    process.execPath,
    [
        fileURLToPath(
            new URL("../node_modules/prisma/build/index.js", import.meta.url)
        ),
        "migrate",
        "deploy",
        "--config",
        fileURLToPath(
            new URL("../packages/db/prisma.config.ts", import.meta.url)
        )
    ],
    {
        cwd: new URL("../", import.meta.url),
        stdio: "inherit",
        env: {
            ...process.env,
            DATABASE_URL: connection.toString(),
            PGOPTIONS: `${process.env.PGOPTIONS ?? ""} ${options}`.trim()
        }
    }
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
