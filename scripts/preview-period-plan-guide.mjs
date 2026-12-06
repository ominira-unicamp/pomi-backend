import { config } from "dotenv";
import { Client } from "pg";
import {
    planGuideMigration,
    snapshotHashSql,
    snapshotSql
} from "./period-plan-guide-migration.mjs";

config({ path: new URL("../.env", import.meta.url), quiet: true });
const client = new Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 5000
});
try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query("SET LOCAL statement_timeout='30s'");
    const result = planGuideMigration((await client.query(snapshotSql)).rows);
    result.snapshotSha256 = (await client.query(snapshotHashSql)).rows[0].hash;
    await client.query("ROLLBACK");
    console.log(JSON.stringify(result, null, 2));
    if (result.blockers.length) process.exitCode = 1;
} finally {
    await client.end();
}
