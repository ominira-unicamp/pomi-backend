import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Client } from "pg";
import {
    planGuideMigration,
    snapshotHashSql,
    snapshotSql
} from "./period-plan-guide-migration.mjs";

const databaseUrl = process.env.POMI_GUIDE_TEST_DATABASE_URL;
const migration = await readFile(
    new URL(
        "../packages/db/prisma/migrations/20261205124328_reorganizar_guia_planejamento/migration.sql",
        import.meta.url
    ),
    "utf8"
);
const base = {
    id: 1,
    mode: "CURRICULUM",
    source: "SUGGESTION",
    curriculumId: null,
    curriculumSuggestionId: 6,
    catalogProgramId: null,
    catalogProgramVariantId: null,
    languageId: null,
    owned: null,
    suggestionVariantId: 5,
    suggestionProgramId: 4,
    variantProgramId: null,
    derivedSuggestionId: null,
    languageValid: true,
    fingerprint: "x",
    classes: [1],
    manualCourses: []
};
test("preview derives program and preserves empty selected modes deterministically", () => {
    const rows = [
        base,
        ...[58, 79].map((id) => ({
            ...base,
            id,
            mode: id === 58 ? "CURRICULUM" : "PROGRAM",
            source: null,
            curriculumSuggestionId: null,
            suggestionVariantId: null,
            suggestionProgramId: null
        }))
    ];
    const a = planGuideMigration(rows);
    assert.deepEqual(a, planGuideMigration([...rows].reverse()));
    assert.equal(a.blockers.length, 0);
    assert.equal(a.changes[0].after.programId, 4);
    assert.equal(a.changes[0].after.variantId, 5);
    assert.equal(a.changes[1].after.mode, "PROGRAM");
    assert.equal(a.changes[2].after.mode, "PROGRAM");
    assert.notEqual(
        a.planSha256,
        planGuideMigration([{ ...base, classes: [2] }]).planSha256
    );
});
test("preview rejects incompatible references", () => {
    assert.ok(
        planGuideMigration([
            {
                ...base,
                catalogProgramId: 4,
                catalogProgramVariantId: 9,
                variantProgramId: 4
            }
        ]).blockers.some((x) => x.reason === "incompatible_suggestion_variant")
    );
    assert.ok(
        planGuideMigration([
            { ...base, curriculumId: 3, owned: false }
        ]).blockers.some((x) => x.reason === "curriculum_not_owned")
    );
});
test(
    "PostgreSQL migration guards, rollback, conversion and preservation",
    { skip: !databaseUrl, timeout: 60000 },
    async () => {
        const url = new URL(databaseUrl);
        assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
        assert.ok(url.pathname.endsWith("_test"));
        assert.notEqual(url.port, "5433");
        const admin = new Client({ connectionString: databaseUrl });
        const name = `pomi_guide_${randomBytes(6).toString("hex")}_test`;
        await admin.connect();
        let c;
        try {
            await admin.query(`CREATE DATABASE "${name}"`);
            url.pathname = `/${name}`;
            c = new Client({ connectionString: url.toString() });
            await c.connect();
            await c.query("SET TIME ZONE 'UTC'");
            await c.query(`CREATE SCHEMA app; CREATE SCHEMA data;
        CREATE TYPE app."PeriodPlanningGuideMode" AS ENUM ('CURRICULUM','PROGRAM','NONE');
        CREATE TYPE app."PeriodPlanningCurriculumSource" AS ENUM ('SAVED','SUGGESTION');
        CREATE TABLE app."Curriculum" (id int PRIMARY KEY,"userId" int);
        CREATE TABLE data."CatalogProgramVariant" (id int PRIMARY KEY,"catalogProgramId" int);
        CREATE TABLE data."CurriculumSuggestion" (id int PRIMARY KEY,"catalogProgramVariantId" int UNIQUE REFERENCES data."CatalogProgramVariant");
        CREATE TABLE data."CatalogLanguage" ("catalogProgramId" int,"languageId" int);
        CREATE TABLE app."PeriodPlanning" (id int PRIMARY KEY,"userId" int,"guideMode" app."PeriodPlanningGuideMode" DEFAULT 'NONE',"curriculumSource" app."PeriodPlanningCurriculumSource","curriculumId" int REFERENCES app."Curriculum","curriculumSuggestionId" int REFERENCES data."CurriculumSuggestion","catalogProgramId" int,"catalogProgramVariantId" int REFERENCES data."CatalogProgramVariant","languageId" int,name text,visibility text,"shareId" text,"updatedAt" timestamptz DEFAULT now());
        CREATE TABLE app."PeriodPlanningManualCourse" ("periodPlanningId" int REFERENCES app."PeriodPlanning", "courseId" int,"createdAt" timestamptz DEFAULT now());
        CREATE TABLE data."_ClassToPeriodPlanning" ("A" int,"B" int REFERENCES app."PeriodPlanning");
        INSERT INTO app."Curriculum" VALUES (3,7);
        INSERT INTO data."CatalogProgramVariant" VALUES (5,4),(9,4);
        INSERT INTO data."CurriculumSuggestion" VALUES (6,5),(10,9);
        INSERT INTO app."PeriodPlanning" (id,"userId","guideMode","curriculumSource","curriculumId","curriculumSuggestionId","catalogProgramId","catalogProgramVariantId",name,visibility,"shareId") VALUES
        (1,7,'CURRICULUM','SAVED',3,NULL,NULL,NULL,'a','PRIVATE','share1'),
        (2,7,'CURRICULUM','SAVED',3,NULL,4,5,'b','FRIENDS','share2'),
        (3,7,'CURRICULUM','SUGGESTION',NULL,6,NULL,NULL,'c','PUBLIC','share3'),
        (4,7,'CURRICULUM','SUGGESTION',NULL,6,4,5,'d','PRIVATE','share4'),
        (58,7,'CURRICULUM',NULL,NULL,NULL,NULL,NULL,'e','FRIENDS','share58'),
        (60,7,'PROGRAM','SAVED',3,NULL,4,5,'f','PRIVATE','share60'),
        (76,7,'PROGRAM','SUGGESTION',NULL,6,NULL,NULL,'g','PRIVATE','share76'),
        (77,7,'PROGRAM','SUGGESTION',NULL,6,4,5,'h','PRIVATE','share77'),
        (79,7,'PROGRAM',NULL,NULL,NULL,NULL,NULL,'i','PRIVATE','share79'),
        (80,7,'PROGRAM',NULL,NULL,NULL,4,5,'j','PRIVATE','share80'),
        (81,7,'NONE',NULL,NULL,NULL,NULL,NULL,'k','PRIVATE','share81');
        INSERT INTO data."_ClassToPeriodPlanning" VALUES (100,58),(101,58),(102,3);
        INSERT INTO app."PeriodPlanningManualCourse" ("periodPlanningId","courseId") VALUES (3,200),(81,201);`);
            const expected = planGuideMigration(
                (await c.query(snapshotSql)).rows
            );
            const hash = (await c.query(snapshotHashSql)).rows[0].hash;
            assert.equal(expected.blockers.length, 0);
            const apply = () => c.query(migration);
            await assert.rejects(apply(), /Stop writers/);
            await c.query("ROLLBACK");
            await c.query(
                "SELECT set_config('pomi.guide_writers_stopped','1',false)"
            );
            await assert.rejects(apply(), /hash/);
            await c.query("ROLLBACK");
            await c.query(
                "SELECT set_config('pomi.guide_migration_hash',$1,false)",
                [hash]
            );
            await c.query(
                "UPDATE app.\"PeriodPlanning\" SET name='changed' WHERE id=1"
            );
            await assert.rejects(apply(), /hash/);
            await c.query("ROLLBACK");
            await c.query(
                "UPDATE app.\"PeriodPlanning\" SET name='a' WHERE id=1"
            );
            assert.equal((await c.query(snapshotHashSql)).rows[0].hash, hash);
            await c.query(
                'UPDATE app."PeriodPlanning" SET "catalogProgramVariantId"=9 WHERE id=4'
            );
            const conflictHash = (await c.query(snapshotHashSql)).rows[0].hash;
            await c.query(
                "SELECT set_config('pomi.guide_migration_hash',$1,false)",
                [conflictHash]
            );
            await assert.rejects(apply(), /Conflicting/);
            await c.query("ROLLBACK");
            assert.equal(
                (
                    await c.query(
                        'SELECT "curriculumSource" FROM app."PeriodPlanning" WHERE id=4'
                    )
                ).rows[0].curriculumSource,
                "SUGGESTION"
            );
            await c.query(
                'UPDATE app."PeriodPlanning" SET "catalogProgramVariantId"=5 WHERE id=4'
            );
            await c.query(
                "SELECT set_config('pomi.guide_migration_hash',$1,false)",
                [hash]
            );
            const preserved = async () =>
                (
                    await c.query(
                        `SELECT jsonb_agg(to_jsonb(p)-'guideMode'-'curriculumSource'-'curriculumSuggestionId'-'catalogProgramId'-'catalogProgramVariantId' ORDER BY id) AS rows FROM app."PeriodPlanning" p`
                    )
                ).rows[0].rows;
            const before = await preserved();
            const links = async () => ({
                classes: (
                    await c.query(
                        'SELECT * FROM data."_ClassToPeriodPlanning" ORDER BY "B", "A"'
                    )
                ).rows,
                manual: (
                    await c.query(
                        'SELECT * FROM app."PeriodPlanningManualCourse" ORDER BY "periodPlanningId", "courseId"'
                    )
                ).rows
            });
            const linksBefore = await links();
            const snapshotBefore = (await c.query(snapshotSql)).rows;
            await assert.rejects(
                c.query(migration.replace("COMMIT;", "SELECT 1 / 0;\nCOMMIT;")),
                /division by zero/
            );
            await c.query("ROLLBACK");
            assert.deepEqual((await c.query(snapshotSql)).rows, snapshotBefore);
            assert.deepEqual(await links(), linksBefore);
            await apply();
            assert.deepEqual(await preserved(), before);
            assert.deepEqual(await links(), linksBefore);
            const rows = (
                await c.query(
                    'SELECT id,"guideMode"::text AS mode,"curriculumId" AS "customCurriculumId","catalogProgramId" AS "programId","catalogProgramVariantId" AS "variantId","curriculumSuggestionId" AS "suggestionId","languageId" FROM app."PeriodPlanning" ORDER BY id'
                )
            ).rows;
            assert.deepEqual(
                rows,
                expected.changes.map((x) => ({ id: x.id, ...x.after }))
            );
            assert.equal(
                (
                    await c.query(
                        'SELECT count(*) FROM data."_ClassToPeriodPlanning"'
                    )
                ).rows[0].count,
                "3"
            );
            assert.equal(
                (
                    await c.query(
                        'SELECT count(*) FROM app."PeriodPlanningManualCourse"'
                    )
                ).rows[0].count,
                "2"
            );
            assert.deepEqual(
                (
                    await c.query(
                        'SELECT "A" FROM data."_ClassToPeriodPlanning" WHERE "B"=58 ORDER BY "A"'
                    )
                ).rows,
                [{ A: 100 }, { A: 101 }]
            );
        } finally {
            if (c) await c.end();
            await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
            await admin.end();
        }
    }
);
