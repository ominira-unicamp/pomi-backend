/*
  Warnings:

  - The values [CURRICULUM] on the enum `PeriodPlanningGuideMode` will be removed. If these variants are still used in the database, this will fail.
  - You are about to drop the column `curriculumSource` on the `PeriodPlanning` table. All the data in the column will be lost.

*/
-- AlterEnum
BEGIN;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '60s';
LOCK TABLE app."PeriodPlanning" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE app."Curriculum", data."CurriculumSuggestion", data."CatalogProgramVariant", data."CatalogLanguage", app."PeriodPlanningManualCourse", data."_ClassToPeriodPlanning" IN SHARE MODE;
CREATE TEMP VIEW pomi_guide_snapshot AS 
SELECT p.id, p."guideMode"::text AS mode, p."curriculumSource"::text AS source,
 p."curriculumId", p."curriculumSuggestionId", p."catalogProgramId", p."catalogProgramVariantId", p."languageId",
 c."userId" = p."userId" AS owned,
 s."catalogProgramVariantId" AS "suggestionVariantId",
 sv."catalogProgramId" AS "suggestionProgramId",
 v."catalogProgramId" AS "variantProgramId",
 ds.id AS "derivedSuggestionId",
 (p."languageId" IS NULL OR EXISTS (SELECT 1 FROM data."CatalogLanguage" l WHERE l."catalogProgramId" = p."catalogProgramId" AND l."languageId" = p."languageId")) AS "languageValid",
 md5(to_jsonb(p)::text) AS fingerprint,
 COALESCE((SELECT jsonb_agg(x."A" ORDER BY x."A") FROM data."_ClassToPeriodPlanning" x WHERE x."B"=p.id),'[]'::jsonb) AS classes,
 COALESCE((SELECT jsonb_agg(to_jsonb(m) ORDER BY m."courseId") FROM app."PeriodPlanningManualCourse" m WHERE m."periodPlanningId"=p.id),'[]'::jsonb) AS "manualCourses"
FROM app."PeriodPlanning" p
LEFT JOIN app."Curriculum" c ON c.id=p."curriculumId"
LEFT JOIN data."CurriculumSuggestion" s ON s.id=p."curriculumSuggestionId"
LEFT JOIN data."CatalogProgramVariant" sv ON sv.id=s."catalogProgramVariantId"
LEFT JOIN data."CatalogProgramVariant" v ON v.id=p."catalogProgramVariantId"
LEFT JOIN data."CurriculumSuggestion" ds ON ds."catalogProgramVariantId"=p."catalogProgramVariantId"
ORDER BY p.id;
DO $guard$
DECLARE actual_hash text;
BEGIN
    IF EXISTS (SELECT 1 FROM pomi_guide_snapshot) THEN
        IF current_setting('pomi.guide_writers_stopped', true) IS DISTINCT FROM '1' THEN
            RAISE EXCEPTION 'Stop writers before migrating period planning guides';
        END IF;
        SELECT hash INTO actual_hash FROM (SELECT encode(sha256(convert_to(COALESCE(json_agg(t ORDER BY id)::text, '[]'), 'UTF8')), 'hex') AS hash FROM (
SELECT p.id, p."guideMode"::text AS mode, p."curriculumSource"::text AS source,
 p."curriculumId", p."curriculumSuggestionId", p."catalogProgramId", p."catalogProgramVariantId", p."languageId",
 c."userId" = p."userId" AS owned,
 s."catalogProgramVariantId" AS "suggestionVariantId",
 sv."catalogProgramId" AS "suggestionProgramId",
 v."catalogProgramId" AS "variantProgramId",
 ds.id AS "derivedSuggestionId",
 (p."languageId" IS NULL OR EXISTS (SELECT 1 FROM data."CatalogLanguage" l WHERE l."catalogProgramId" = p."catalogProgramId" AND l."languageId" = p."languageId")) AS "languageValid",
 md5(to_jsonb(p)::text) AS fingerprint,
 COALESCE((SELECT jsonb_agg(x."A" ORDER BY x."A") FROM data."_ClassToPeriodPlanning" x WHERE x."B"=p.id),'[]'::jsonb) AS classes,
 COALESCE((SELECT jsonb_agg(to_jsonb(m) ORDER BY m."courseId") FROM app."PeriodPlanningManualCourse" m WHERE m."periodPlanningId"=p.id),'[]'::jsonb) AS "manualCourses"
FROM app."PeriodPlanning" p
LEFT JOIN app."Curriculum" c ON c.id=p."curriculumId"
LEFT JOIN data."CurriculumSuggestion" s ON s.id=p."curriculumSuggestionId"
LEFT JOIN data."CatalogProgramVariant" sv ON sv.id=s."catalogProgramVariantId"
LEFT JOIN data."CatalogProgramVariant" v ON v.id=p."catalogProgramVariantId"
LEFT JOIN data."CurriculumSuggestion" ds ON ds."catalogProgramVariantId"=p."catalogProgramVariantId"
ORDER BY p.id) t) h;
        IF current_setting('pomi.guide_migration_hash', true) IS DISTINCT FROM actual_hash THEN
            RAISE EXCEPTION 'Period planning guide preview hash is missing or stale';
        END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM pomi_guide_snapshot WHERE
        ("curriculumId" IS NOT NULL AND owned IS DISTINCT FROM true)
        OR ("curriculumId" IS NOT NULL AND "curriculumSuggestionId" IS NOT NULL)
        OR ("curriculumSuggestionId" IS NOT NULL AND "suggestionVariantId" IS NULL)
        OR ("catalogProgramId" IS NOT NULL AND "variantProgramId" IS DISTINCT FROM "catalogProgramId")
        OR ("catalogProgramVariantId" IS NOT NULL AND "catalogProgramId" IS NULL)
        OR ("curriculumSuggestionId" IS NOT NULL AND "catalogProgramVariantId" IS NOT NULL AND "suggestionVariantId" IS DISTINCT FROM "catalogProgramVariantId")
        OR NOT "languageValid"
        OR ((source IS NOT DISTINCT FROM 'SAVED') <> ("curriculumId" IS NOT NULL))
        OR ((source IS NOT DISTINCT FROM 'SUGGESTION') <> ("curriculumSuggestionId" IS NOT NULL))
    ) THEN
        RAISE EXCEPTION 'Conflicting period planning guide references; inspect preview blockers';
    END IF;
END $guard$;
DROP VIEW pomi_guide_snapshot;
UPDATE app."PeriodPlanning" p
SET "catalogProgramId"=v."catalogProgramId", "catalogProgramVariantId"=s."catalogProgramVariantId"
FROM data."CurriculumSuggestion" s JOIN data."CatalogProgramVariant" v ON v.id=s."catalogProgramVariantId"
WHERE p."curriculumSuggestionId"=s.id AND p."catalogProgramId" IS NULL;
UPDATE app."PeriodPlanning" p SET "curriculumSuggestionId"=s.id
FROM data."CurriculumSuggestion" s
WHERE p."catalogProgramVariantId"=s."catalogProgramVariantId" AND p."curriculumSuggestionId" IS NULL;

CREATE TYPE "app"."PeriodPlanningGuideMode_new" AS ENUM ('CUSTOM_CURRICULUM', 'PROGRAM', 'NONE');
ALTER TABLE "app"."PeriodPlanning" ALTER COLUMN "guideMode" DROP DEFAULT;
ALTER TABLE "app"."PeriodPlanning" ALTER COLUMN "guideMode" TYPE "app"."PeriodPlanningGuideMode_new" USING ((CASE WHEN "guideMode"::text = 'CURRICULUM' THEN CASE WHEN "curriculumId" IS NOT NULL THEN 'CUSTOM_CURRICULUM' ELSE 'PROGRAM' END ELSE "guideMode"::text END)::"app"."PeriodPlanningGuideMode_new");
ALTER TYPE "app"."PeriodPlanningGuideMode" RENAME TO "PeriodPlanningGuideMode_old";
ALTER TYPE "app"."PeriodPlanningGuideMode_new" RENAME TO "PeriodPlanningGuideMode";
DROP TYPE "app"."PeriodPlanningGuideMode_old";
ALTER TABLE "app"."PeriodPlanning" ALTER COLUMN "guideMode" SET DEFAULT 'NONE';

-- AlterTable
ALTER TABLE "app"."PeriodPlanning" DROP COLUMN "curriculumSource";

-- DropEnum
DROP TYPE "app"."PeriodPlanningCurriculumSource";

COMMIT;
