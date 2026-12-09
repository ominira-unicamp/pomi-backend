import type { PrismaClient } from "../prisma/generated/client.js";
import {
    dataRepresentationVersions,
    type DataRevisionResource
} from "./dataRevisions.js";

export function dataRevisionHashSql(resource: DataRevisionResource): string {
    const programRows = `WITH programs AS MATERIALIZED (SELECT * FROM data."CatalogProgram" WHERE "catalogId"=$1),
variants AS MATERIALIZED (SELECT v.* FROM data."CatalogProgramVariant" v WHERE v."catalogProgramId" IN (SELECT id FROM programs)),
languages AS MATERIALIZED (SELECT l.* FROM data."CatalogLanguage" l WHERE l."catalogProgramId" IN (SELECT id FROM programs)),
blocks AS MATERIALIZED (SELECT b.* FROM data."CourseBlock" b WHERE b."catalogProgramId" IN (SELECT id FROM programs) OR b."catalogProgramVariantId" IN (SELECT id FROM variants) OR b."catalogLanguageId" IN (SELECT id FROM languages)),
requirements AS MATERIALIZED (SELECT r.* FROM data."CourseRequirement" r WHERE r."courseBlockId" IN (SELECT id FROM blocks)),
rows AS (
SELECT 'CatalogProgram'::text source,id,to_jsonb(x) body FROM programs x
UNION ALL SELECT 'Catalog',id,to_jsonb(x) FROM data."Catalog" x WHERE id=$1
UNION ALL SELECT 'CatalogProgramVariant',id,to_jsonb(x) FROM variants x
UNION ALL SELECT 'CatalogLanguage',id,to_jsonb(x) FROM languages x
UNION ALL SELECT 'CourseBlock',id,to_jsonb(x) FROM blocks x
UNION ALL SELECT 'CourseRequirement',id,to_jsonb(x) FROM requirements x
UNION ALL SELECT 'Program',id,to_jsonb(x) FROM data."Program" x WHERE id IN (SELECT "programId" FROM programs UNION SELECT "programId" FROM variants)
UNION ALL SELECT 'Specialization',id,to_jsonb(x) FROM data."Specialization" x WHERE id IN (SELECT "specializationId" FROM variants)
UNION ALL SELECT 'Language',id,to_jsonb(x) FROM data."Language" x WHERE id IN (SELECT "languageId" FROM languages)
UNION ALL SELECT 'Course',id,jsonb_build_array(id,code,name) FROM data."Course" x WHERE id IN (SELECT "courseId" FROM requirements)
UNION ALL SELECT 'CatalogCourse',id,jsonb_build_array(id,"catalogId","courseId") FROM data."CatalogCourse" x WHERE "catalogId"=$1 AND "courseId" IN (SELECT "courseId" FROM requirements)
UNION ALL SELECT 'CurriculumSuggestion',id,to_jsonb(x) FROM data."CurriculumSuggestion" x WHERE "catalogProgramVariantId" IN (SELECT id FROM variants)
)`;
    const courseRows = `WITH courses AS MATERIALIZED (SELECT * FROM data."CatalogCourse" WHERE "catalogId"=$1),
groups AS MATERIALIZED (SELECT g.* FROM data."CatalogCoursePrerequisiteGroup" g WHERE "catalogCourseId" IN (SELECT id FROM courses)),
items AS MATERIALIZED (SELECT i.* FROM data."CatalogCoursePrerequisiteItem" i WHERE "groupId" IN (SELECT id FROM groups)),
identities AS MATERIALIZED (SELECT c.* FROM data."Course" c WHERE id IN (SELECT "courseId" FROM courses UNION SELECT "courseId" FROM items)),
rows AS (
SELECT 'CatalogCourse'::text source,id,to_jsonb(x) body FROM courses x
UNION ALL SELECT 'Catalog',id,to_jsonb(x) FROM data."Catalog" x WHERE id=$1
UNION ALL SELECT 'CatalogCoursePrerequisiteGroup',id,to_jsonb(x) FROM groups x
UNION ALL SELECT 'CatalogCoursePrerequisiteItem',id,to_jsonb(x) FROM items x
UNION ALL SELECT 'Course',id,to_jsonb(x) FROM identities x
UNION ALL SELECT 'Coordinator',id,to_jsonb(x) FROM data."Coordinator" x WHERE id IN (SELECT "coordinatorId" FROM courses)
UNION ALL SELECT 'Unit',id,to_jsonb(x) FROM data."Unit" x WHERE id IN (SELECT "unitId" FROM identities)
)`;
    const scheduleRows = `WITH classes AS MATERIALIZED (SELECT * FROM data."Class" WHERE "studyPeriodId"=$1),
schedules AS MATERIALIZED (SELECT s.* FROM data."ClassSchedule" s WHERE "classId" IN (SELECT id FROM classes)),
courses AS MATERIALIZED (SELECT c.* FROM data."Course" c WHERE id IN (SELECT "courseId" FROM classes)),
rows AS (
SELECT 'ClassSchedule'::text source,id,to_jsonb(x) body FROM schedules x
UNION ALL SELECT 'Class',id,to_jsonb(x) FROM classes x
UNION ALL SELECT 'StudyPeriod',id,to_jsonb(x) FROM data."StudyPeriod" x WHERE id=$1
UNION ALL SELECT 'Room',id,to_jsonb(x) FROM data."Room" x WHERE id IN (SELECT "roomId" FROM schedules)
UNION ALL SELECT 'Course',id,to_jsonb(x) FROM courses x
UNION ALL SELECT 'Unit',id,to_jsonb(x) FROM data."Unit" x WHERE id IN (SELECT "unitId" FROM courses)
)`;
    const globalCourseRows = `WITH rows AS (
SELECT 'Course'::text source,id::text id,to_jsonb(x) body FROM data."Course" x WHERE $1=0
UNION ALL SELECT 'Unit',id::text,to_jsonb(x) FROM data."Unit" x WHERE id IN (SELECT "unitId" FROM data."Course")
UNION ALL SELECT 'CourseContainment',id::text,to_jsonb(x) FROM data."CourseContainment" x
UNION ALL SELECT 'CourseContainmentGroup',id::text,to_jsonb(x) FROM data."CourseContainmentGroup" x
UNION ALL SELECT 'CourseContainmentMember',id::text,to_jsonb(x) FROM data."CourseContainmentMember" x
UNION ALL SELECT 'CourseTag',jsonb_build_array("courseId","tagId")::text,to_jsonb(x) FROM app."CourseTag" x
UNION ALL SELECT 'CatalogCourse',id::text,jsonb_build_array(id,"catalogId","courseId") FROM data."CatalogCourse" x
UNION ALL SELECT 'Catalog',id::text,jsonb_build_array(id,year) FROM data."Catalog" x
)`;
    const classRows = `WITH classes AS MATERIALIZED (SELECT * FROM data."Class" WHERE "studyPeriodId"=$1),
courses AS MATERIALIZED (SELECT c.* FROM data."Course" c WHERE id IN (SELECT "courseId" FROM classes)),
rows AS (
SELECT 'Class'::text source,id::text id,to_jsonb(x) body FROM classes x
UNION ALL SELECT 'StudyPeriod',id::text,to_jsonb(x) FROM data."StudyPeriod" x WHERE id=$1
UNION ALL SELECT 'Course',id::text,jsonb_build_array(id,code,"unitId") FROM courses x
UNION ALL SELECT 'Unit',id::text,to_jsonb(x) FROM data."Unit" x WHERE id IN (SELECT "unitId" FROM courses)
UNION ALL SELECT 'Professor',id::text,jsonb_build_array(id,name) FROM data."Professor" x WHERE id IN (SELECT "B" FROM data."_ClassToProfessor" WHERE "A" IN (SELECT id FROM classes))
UNION ALL SELECT '_ClassToProfessor',jsonb_build_array("A","B")::text,to_jsonb(x) FROM data."_ClassToProfessor" x WHERE "A" IN (SELECT id FROM classes)
UNION ALL SELECT 'ClassReservation',jsonb_build_array("classId","programId")::text,to_jsonb(x) FROM data."ClassReservation" x WHERE "classId" IN (SELECT id FROM classes)
UNION ALL SELECT 'Program',id::text,jsonb_build_array(id,code,name) FROM data."Program" x WHERE id IN (SELECT "programId" FROM data."ClassReservation" WHERE "classId" IN (SELECT id FROM classes))
)`;
    return `${resource === "courses" ? globalCourseRows : resource === "classes" ? classRows : resource === "catalog-programs" ? programRows : resource === "catalog-courses" ? courseRows : scheduleRows}
SELECT encode(sha256(convert_to(COALESCE(jsonb_agg(jsonb_build_array(source,body) ORDER BY source COLLATE "C",id),'[]'::jsonb)::text,'UTF8')),'hex') AS hash FROM rows`;
}

export async function verifyDataRevision(
    prisma: PrismaClient,
    resource: DataRevisionResource,
    scopeId: number
) {
    const observation = await prisma.$transaction(
        async (tx) => {
            await tx.$executeRawUnsafe("SET LOCAL statement_timeout='30s'");
            await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
            const state = await tx.dataRevisionState.findUniqueOrThrow({
                where: { id: 1 }
            });
            const generation = await tx.dataResourceRevision.findUniqueOrThrow({
                where: { resource_scopeId: { resource, scopeId } }
            });
            const publication = await tx.dataResourcePublicationHead.findUnique(
                { where: { resource_scopeId: { resource, scopeId } } }
            );
            const [content] = await tx.$queryRawUnsafe<Array<{ hash: string }>>(
                dataRevisionHashSql(resource),
                scopeId
            );
            const pending =
                !publication ||
                publication.datasetEpoch !== state.datasetEpoch ||
                publication.processedGeneration !== generation.revision ||
                publication.representationVersion !==
                    dataRepresentationVersions[resource] ||
                publication.hashSchemaVersion !== 1;
            return {
                resource,
                scopeId,
                datasetEpoch: state.datasetEpoch,
                observedRevision: publication?.revision ?? 0n,
                representationVersion: dataRepresentationVersions[resource],
                hashSchemaVersion: 1,
                contentHash: content.hash,
                result: pending
                    ? "PENDING"
                    : publication.contentHash === content.hash
                      ? "MATCH"
                      : "DIVERGENCE"
            };
        },
        { isolationLevel: "RepeatableRead", timeout: 35_000 }
    );
    const saved = await prisma.dataResourceVerification.create({
        data: observation
    });
    return { ...saved, observedRevision: saved.observedRevision.toString() };
}
