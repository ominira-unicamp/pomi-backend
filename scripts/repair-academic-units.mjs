import "dotenv/config";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import pg from "pg";
import { academicUnitRepairPlan } from "./academic-unit-repair-plan.mjs";

const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 10000
});
const tables = [
    'data."Course"',
    'data."Program"',
    'data."Department"',
    'unicamp_data_portal."data_portal_professor_profile"'
];
const applyHash = process.argv
    .find((arg) => arg.startsWith("--apply="))
    ?.slice(8);
try {
    await client.connect();
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query(
        'LOCK TABLE data."Unit", data."Course", data."Program", data."Department", unicamp_data_portal."data_portal_professor_profile" IN SHARE ROW EXCLUSIVE MODE'
    );
    const units = (
        await client.query('SELECT id, code, name FROM data."Unit" ORDER BY id')
    ).rows;
    const plan = academicUnitRepairPlan(units);
    const ids = plan.map((entry) => entry.from);
    const references = {};
    for (const table of tables)
        references[table] = (
            await client.query(
                `SELECT id, "unitId" FROM ${table} WHERE "unitId" = ANY($1::int[]) ORDER BY id`,
                [ids]
            )
        ).rows;
    const preview = { units, plan, references };
    const sha256 = createHash("sha256")
        .update(JSON.stringify(preview))
        .digest("hex");
    console.log(
        JSON.stringify({
            sha256,
            unitsBefore: units.length,
            duplicates: plan.length,
            references: Object.fromEntries(
                Object.entries(references).map(([table, rows]) => [
                    table,
                    rows.length
                ])
            )
        })
    );
    if (applyHash) {
        if (applyHash !== sha256)
            throw new Error("A prévia mudou; revise antes de aplicar");
        const backup = `/tmp/pomi-academic-units-${randomUUID()}.json`;
        await writeFile(backup, JSON.stringify(preview, null, 2), {
            mode: 0o600,
            flag: "wx"
        });
        await client.query(
            "SELECT set_config('pomi.audit_context', $1, true)",
            [
                JSON.stringify({
                    source: "injection",
                    injectionName: "academic-units-repair",
                    runId: randomUUID(),
                    mode: "inject"
                })
            ]
        );
        for (const { from, to } of plan) {
            for (const table of Object.keys(references))
                await client.query(
                    `UPDATE ${table} SET "unitId" = $1 WHERE "unitId" = $2`,
                    [to, from]
                );
            await client.query('DELETE FROM data."Unit" WHERE id = $1', [from]);
        }
        await client.query("COMMIT");
        console.log(JSON.stringify({ applied: plan.length, backup }));
    } else {
        await client.query("ROLLBACK");
    }
} catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(error.message);
    process.exitCode = 1;
} finally {
    await client.end();
}
