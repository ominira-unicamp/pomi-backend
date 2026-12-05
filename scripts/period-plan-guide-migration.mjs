import { createHash } from "node:crypto";

export const snapshotSql = `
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
ORDER BY p.id`;

export function planGuideMigration(rows) {
    const sorted = [...rows].sort((a, b) => a.id - b.id);
    const blockers = [];
    const changes = sorted.map((row) => {
        const issues = [];
        if (row.curriculumId != null && !row.owned)
            issues.push("curriculum_not_owned");
        if (row.curriculumId != null && row.curriculumSuggestionId != null)
            issues.push("multiple_legacy_curriculum_sources");
        if (
            row.curriculumSuggestionId != null &&
            row.suggestionVariantId == null
        )
            issues.push("missing_suggestion");
        if (
            row.catalogProgramId != null &&
            row.variantProgramId !== row.catalogProgramId
        )
            issues.push("incompatible_program_variant");
        if (row.catalogProgramVariantId != null && row.catalogProgramId == null)
            issues.push("incomplete_program");
        if (
            row.curriculumSuggestionId != null &&
            row.catalogProgramVariantId != null &&
            row.suggestionVariantId !== row.catalogProgramVariantId
        )
            issues.push("incompatible_suggestion_variant");
        if (!row.languageValid) issues.push("incompatible_language");
        if (
            (row.source === "SAVED") !== (row.curriculumId != null) ||
            (row.source === "SUGGESTION") !==
                (row.curriculumSuggestionId != null)
        )
            issues.push("inconsistent_legacy_source");
        for (const reason of issues) blockers.push({ id: row.id, reason });
        return {
            id: row.id,
            before: {
                mode: row.mode,
                customCurriculumId: row.curriculumId,
                programId: row.catalogProgramId,
                variantId: row.catalogProgramVariantId,
                suggestionId: row.curriculumSuggestionId,
                languageId: row.languageId
            },
            after: {
                mode:
                    row.mode === "CURRICULUM"
                        ? row.curriculumId != null
                            ? "CUSTOM_CURRICULUM"
                            : "PROGRAM"
                        : row.mode,
                customCurriculumId: row.curriculumId,
                programId: row.catalogProgramId ?? row.suggestionProgramId,
                variantId:
                    row.catalogProgramVariantId ?? row.suggestionVariantId,
                suggestionId:
                    row.curriculumSuggestionId ?? row.derivedSuggestionId,
                languageId: row.languageId
            }
        };
    });
    return {
        planSha256: createHash("sha256")
            .update(JSON.stringify(sorted))
            .digest("hex"),
        blockers,
        changes
    };
}

export const snapshotHashSql = `SELECT encode(sha256(convert_to(COALESCE(json_agg(t ORDER BY id)::text, '[]'), 'UTF8')), 'hex') AS hash FROM (${snapshotSql}) t`;
