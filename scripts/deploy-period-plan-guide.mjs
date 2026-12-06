import { spawnSync } from "node:child_process";

const hash = process.env.POMI_GUIDE_MIGRATION_SHA256;
if (
    !/^[a-f0-9]{64}$/.test(hash ?? "") ||
    process.env.POMI_GUIDE_WRITERS_STOPPED !== "1"
) {
    throw new Error(
        "Require an approved POMI_GUIDE_MIGRATION_SHA256 and POMI_GUIDE_WRITERS_STOPPED=1 after stopping writers."
    );
}
const result = spawnSync("npm", ["run", "prisma:deploy"], {
    cwd: new URL("../", import.meta.url),
    stdio: "inherit",
    env: {
        ...process.env,
        PGOPTIONS: `${process.env.PGOPTIONS ?? ""} -c pomi.guide_migration_hash=${hash} -c pomi.guide_writers_stopped=1`
    }
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
