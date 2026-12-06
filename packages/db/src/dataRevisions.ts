import type { PrismaClient } from "../prisma/generated/client.js";

export const dataRevisionResources = [
    "catalog-courses",
    "catalog-programs",
    "class-schedules",
    "courses",
    "classes"
] as const;
export type DataRevisionResource = (typeof dataRevisionResources)[number];
export const dataRepresentationVersions: Record<DataRevisionResource, string> =
    {
        "catalog-courses": "1",
        "catalog-programs": "1",
        "class-schedules": "1",
        "courses": "1",
        "classes": "1"
    };

export const dataRevisionTables = [
    "Catalog",
    "CatalogCourse",
    "CatalogCoursePrerequisiteGroup",
    "CatalogCoursePrerequisiteItem",
    "Coordinator",
    "Course",
    "Unit",
    "CatalogProgram",
    "CatalogProgramVariant",
    "Program",
    "Specialization",
    "CatalogLanguage",
    "Language",
    "CourseBlock",
    "CourseRequirement",
    "CurriculumSuggestion",
    "ClassSchedule",
    "Class",
    "Room",
    "StudyPeriod",
    "CourseContainment",
    "CourseContainmentGroup",
    "CourseContainmentMember",
    "CourseTag",
    "Professor",
    "ClassReservation",
    "_ClassToProfessor"
] as const;

const blockCatalogs = `SELECT cp."catalogId" FROM data."CourseBlock" b
LEFT JOIN data."CatalogProgramVariant" v ON v.id=b."catalogProgramVariantId"
LEFT JOIN data."CatalogLanguage" l ON l.id=b."catalogLanguageId"
JOIN data."CatalogProgram" cp ON cp.id=COALESCE(b."catalogProgramId",v."catalogProgramId",l."catalogProgramId")`;

function revisionTableSql(table: string) {
    return `${table === "CourseTag" ? "app" : "data"}."${table}"`;
}

export function dataRevisionInstallationSql(): string[] {
    const scopes = `CREATE OR REPLACE FUNCTION data."resourceRevisionScopes"(t text,r jsonb)
RETURNS TABLE(resource text,"scopeId" integer) LANGUAGE plpgsql AS $$
DECLARE i integer := (r->>'id')::integer;
BEGIN
CASE t
WHEN 'Catalog' THEN RETURN QUERY SELECT 'courses'::text,0; RETURN QUERY SELECT x,i FROM unnest(ARRAY['catalog-courses','catalog-programs']) x;
WHEN 'CatalogCourse' THEN RETURN QUERY SELECT 'courses'::text,0; RETURN QUERY SELECT x,(r->>'catalogId')::integer FROM unnest(ARRAY['catalog-courses','catalog-programs']) x;
WHEN 'CatalogCoursePrerequisiteGroup' THEN RETURN QUERY SELECT 'catalog-courses'::text,c."catalogId" FROM data."CatalogCourse" c WHERE c.id=(r->>'catalogCourseId')::integer;
WHEN 'CatalogCoursePrerequisiteItem' THEN RETURN QUERY SELECT 'catalog-courses'::text,c."catalogId" FROM data."CatalogCourse" c JOIN data."CatalogCoursePrerequisiteGroup" g ON g."catalogCourseId"=c.id WHERE g.id=(r->>'groupId')::integer;
WHEN 'Coordinator' THEN RETURN QUERY SELECT 'catalog-courses'::text,c."catalogId" FROM data."CatalogCourse" c WHERE c."coordinatorId"=i;
WHEN 'Course' THEN
RETURN QUERY SELECT 'courses'::text,0;
RETURN QUERY SELECT 'classes'::text,c."studyPeriodId" FROM data."Class" c WHERE c."courseId"=i;
RETURN QUERY SELECT 'catalog-courses'::text,c."catalogId" FROM data."CatalogCourse" c WHERE c."courseId"=i
UNION SELECT 'catalog-courses',c."catalogId" FROM data."CatalogCourse" c JOIN data."CatalogCoursePrerequisiteGroup" g ON g."catalogCourseId"=c.id JOIN data."CatalogCoursePrerequisiteItem" p ON p."groupId"=g.id WHERE p."courseId"=i
UNION SELECT 'catalog-programs',q."catalogId" FROM (${blockCatalogs} JOIN data."CourseRequirement" cr ON cr."courseBlockId"=b.id WHERE cr."courseId"=i) q
UNION SELECT 'class-schedules',c."studyPeriodId" FROM data."Class" c WHERE c."courseId"=i;
WHEN 'Unit' THEN RETURN QUERY SELECT s.* FROM data."Course" c CROSS JOIN LATERAL data."resourceRevisionScopes"('Course',to_jsonb(c)) s WHERE c."unitId"=i;
WHEN 'CatalogProgram' THEN RETURN QUERY SELECT 'catalog-programs'::text,(r->>'catalogId')::integer;
WHEN 'CatalogProgramVariant','CatalogLanguage' THEN RETURN QUERY SELECT 'catalog-programs'::text,c."catalogId" FROM data."CatalogProgram" c WHERE c.id=(r->>'catalogProgramId')::integer;
WHEN 'Program' THEN RETURN QUERY SELECT 'classes'::text,c."studyPeriodId" FROM data."Class" c JOIN data."ClassReservation" r ON r."classId"=c.id WHERE r."programId"=i; RETURN QUERY SELECT 'catalog-programs'::text,c."catalogId" FROM data."CatalogProgram" c WHERE c."programId"=i OR c.id IN (SELECT v."catalogProgramId" FROM data."CatalogProgramVariant" v WHERE v."programId"=i);
WHEN 'Specialization' THEN RETURN QUERY SELECT 'catalog-programs'::text,c."catalogId" FROM data."CatalogProgram" c JOIN data."CatalogProgramVariant" v ON v."catalogProgramId"=c.id WHERE v."specializationId"=i;
WHEN 'Language' THEN RETURN QUERY SELECT 'catalog-programs'::text,c."catalogId" FROM data."CatalogProgram" c JOIN data."CatalogLanguage" l ON l."catalogProgramId"=c.id WHERE l."languageId"=i;
WHEN 'CourseBlock' THEN RETURN QUERY SELECT 'catalog-programs'::text,c."catalogId" FROM data."CatalogProgram" c WHERE c.id=(r->>'catalogProgramId')::integer OR c.id IN (SELECT v."catalogProgramId" FROM data."CatalogProgramVariant" v WHERE v.id=(r->>'catalogProgramVariantId')::integer) OR c.id IN (SELECT l."catalogProgramId" FROM data."CatalogLanguage" l WHERE l.id=(r->>'catalogLanguageId')::integer);
WHEN 'CourseRequirement' THEN RETURN QUERY SELECT 'catalog-programs'::text,q."catalogId" FROM (${blockCatalogs} WHERE b.id=(r->>'courseBlockId')::integer) q;
WHEN 'CurriculumSuggestion' THEN RETURN QUERY SELECT 'catalog-programs'::text,c."catalogId" FROM data."CatalogProgram" c JOIN data."CatalogProgramVariant" v ON v."catalogProgramId"=c.id WHERE v.id=(r->>'catalogProgramVariantId')::integer;
WHEN 'ClassSchedule' THEN RETURN QUERY SELECT 'class-schedules'::text,c."studyPeriodId" FROM data."Class" c WHERE c.id=(r->>'classId')::integer;
WHEN 'Class' THEN RETURN QUERY SELECT x,(r->>'studyPeriodId')::integer FROM unnest(ARRAY['class-schedules','classes']) x;
WHEN 'Room' THEN RETURN QUERY SELECT 'class-schedules'::text,c."studyPeriodId" FROM data."Class" c JOIN data."ClassSchedule" s ON s."classId"=c.id WHERE s."roomId"=i;
WHEN 'StudyPeriod' THEN RETURN QUERY SELECT x,i FROM unnest(ARRAY['class-schedules','classes']) x;
WHEN 'CourseContainment','CourseContainmentGroup','CourseContainmentMember','CourseTag' THEN RETURN QUERY SELECT 'courses'::text,0;
WHEN 'Professor' THEN RETURN QUERY SELECT 'classes'::text,c."studyPeriodId" FROM data."Class" c JOIN data."_ClassToProfessor" p ON p."A"=c.id WHERE p."B"=i;
WHEN 'ClassReservation','_ClassToProfessor' THEN RETURN QUERY SELECT 'classes'::text,c."studyPeriodId" FROM data."Class" c WHERE c.id=COALESCE((r->>'classId')::integer,(r->>'A')::integer);
ELSE RAISE EXCEPTION 'Unsupported revision table %',t;
END CASE;
END $$`;
    const truncate = `CREATE OR REPLACE FUNCTION data."rejectRevisionTruncate"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'TRUNCATE requires an explicit dataset epoch reset procedure'; END $$`;
    const serialize = `CREATE OR REPLACE FUNCTION data."serializeRevisionWrites"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN RAISE EXCEPTION 'Revision-covered writes require READ COMMITTED isolation'; END IF; PERFORM pg_advisory_xact_lock(708046,1); RETURN NULL; END $$`;
    const capture = `CREATE OR REPLACE FUNCTION data."captureResourceRevision"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous_row jsonb; next_row jsonb; affected record;
BEGIN
IF TG_OP='UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NEW; END IF;
previous_row := CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END;
next_row := CASE WHEN TG_OP IN ('UPDATE','INSERT') THEN to_jsonb(NEW) END;
FOR affected IN
SELECT DISTINCT s.resource,s."scopeId" FROM (
SELECT * FROM data."resourceRevisionScopes"(TG_TABLE_NAME,previous_row) WHERE previous_row IS NOT NULL
UNION SELECT * FROM data."resourceRevisionScopes"(TG_TABLE_NAME,next_row) WHERE next_row IS NOT NULL
) s WHERE s."scopeId" IS NOT NULL ORDER BY s.resource,s."scopeId"
LOOP
INSERT INTO app."DataResourceRevision" (resource,"scopeId",revision,"changedAt") VALUES (affected.resource,affected."scopeId",1,clock_timestamp())
ON CONFLICT (resource,"scopeId") DO UPDATE SET revision=app."DataResourceRevision".revision+1,"changedAt"=clock_timestamp();
IF NULLIF(current_setting('pomi.audit_context',true),'') IS NOT NULL AND (current_setting('pomi.audit_context',true)::jsonb->>'publicationBatchId') IS NOT NULL THEN
INSERT INTO app."DataPublicationBatchScope" ("batchId",resource,"scopeId") VALUES ((current_setting('pomi.audit_context',true)::jsonb->>'publicationBatchId')::uuid,affected.resource,affected."scopeId") ON CONFLICT DO NOTHING;
END IF;
END LOOP;
IF TG_OP='DELETE' THEN RETURN OLD; END IF;
RETURN NEW;
END $$`;
    return [
        scopes,
        `CREATE OR REPLACE FUNCTION app."rejectPublicationMutation"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Published revisions are immutable'; END $$`,
        `DROP TRIGGER IF EXISTS "rejectPublicationMutation" ON app."DataResourcePublication"`,
        `CREATE TRIGGER "rejectPublicationMutation" BEFORE UPDATE OR DELETE ON app."DataResourcePublication" FOR EACH ROW EXECUTE FUNCTION app."rejectPublicationMutation"()`,
        `DROP TRIGGER IF EXISTS "rejectPublicationTruncate" ON app."DataResourcePublication"`,
        `CREATE TRIGGER "rejectPublicationTruncate" BEFORE TRUNCATE ON app."DataResourcePublication" FOR EACH STATEMENT EXECUTE FUNCTION app."rejectPublicationMutation"()`,
        `CREATE OR REPLACE FUNCTION app."validatePublicationHead"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NOT EXISTS (SELECT 1 FROM app."DataResourcePublication" p WHERE p."datasetEpoch"=NEW."datasetEpoch" AND p.resource=NEW.resource AND p."scopeId"=NEW."scopeId" AND p.revision=NEW.revision AND p."contentHash"=NEW."contentHash" AND p."hashSchemaVersion"=NEW."hashSchemaVersion" AND p."representationVersion"=NEW."representationVersion") THEN RAISE EXCEPTION 'Publication head requires a matching immutable revision and hash'; END IF; RETURN NEW; END $$`,
        `DROP TRIGGER IF EXISTS "validatePublicationHead" ON app."DataResourcePublicationHead"`,
        `CREATE TRIGGER "validatePublicationHead" BEFORE INSERT OR UPDATE ON app."DataResourcePublicationHead" FOR EACH ROW EXECUTE FUNCTION app."validatePublicationHead"()`,
        capture,
        truncate,
        serialize,
        ...dataRevisionTables.flatMap((table) => [
            `DROP TRIGGER IF EXISTS "serializeRevisionWrites" ON ${revisionTableSql(table)}`,
            `CREATE TRIGGER "serializeRevisionWrites" BEFORE INSERT OR UPDATE OR DELETE ON ${revisionTableSql(table)} FOR EACH STATEMENT EXECUTE FUNCTION data."serializeRevisionWrites"()`,
            `DROP TRIGGER IF EXISTS "rejectRevisionTruncate" ON ${revisionTableSql(table)}`,
            `CREATE TRIGGER "rejectRevisionTruncate" BEFORE TRUNCATE ON ${revisionTableSql(table)} FOR EACH STATEMENT EXECUTE FUNCTION data."rejectRevisionTruncate"()`,
            `DROP TRIGGER IF EXISTS "captureResourceRevision" ON ${revisionTableSql(table)}`,
            `CREATE TRIGGER "captureResourceRevision" BEFORE INSERT OR UPDATE OR DELETE ON ${revisionTableSql(table)} FOR EACH ROW EXECUTE FUNCTION data."captureResourceRevision"()`
        ]),
        `INSERT INTO app."DataRevisionState" (id,"datasetEpoch") VALUES (1,gen_random_uuid()) ON CONFLICT DO NOTHING`,
        `INSERT INTO app."DataResourceRevision" (resource,"scopeId",revision,"changedAt") SELECT r,c.id,1,now() FROM data."Catalog" c CROSS JOIN unnest(ARRAY['catalog-courses','catalog-programs']) r ON CONFLICT DO NOTHING`,
        `INSERT INTO app."DataResourceRevision" (resource,"scopeId",revision,"changedAt") SELECT r,id,1,now() FROM data."StudyPeriod" CROSS JOIN unnest(ARRAY['class-schedules','classes']) r ON CONFLICT DO NOTHING`,
        `INSERT INTO app."DataResourceRevision" (resource,"scopeId",revision,"changedAt") VALUES ('courses',0,1,now()) ON CONFLICT DO NOTHING`
    ];
}

export async function installDataRevisions(prisma: PrismaClient) {
    await prisma.$transaction(
        async (tx) => {
            await tx.$executeRawUnsafe("SET LOCAL lock_timeout='5s'");
            await tx.$executeRawUnsafe(
                "SELECT pg_advisory_xact_lock(708046,1)"
            );
            await tx.$executeRawUnsafe(
                `LOCK TABLE ${dataRevisionTables.map(revisionTableSql).join(",")} IN SHARE ROW EXCLUSIVE MODE`
            );
            for (const sql of dataRevisionInstallationSql())
                await tx.$executeRawUnsafe(sql);
        },
        { timeout: 60_000, maxWait: 10_000 }
    );
}
