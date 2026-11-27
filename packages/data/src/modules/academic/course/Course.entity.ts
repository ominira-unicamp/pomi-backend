import z from "zod";

import IO from "#/modules/academic/course/Course.contract.js";
import catalogCourseEntity from "#/modules/catalog/catalog-course/CatalogCourse.entity.js";
import { MyPrisma } from "@pomi/db";

const prismaCourseFieldSelection = {
    include: {
        containment: {
            select: {
                groups: {
                    select: {
                        members: {
                            select: { courseId: true, prerequisiteOnly: true }
                        }
                    }
                }
            }
        },
        catalogCourses: {
            ...catalogCourseEntity.selection,
            orderBy: { catalog: { year: "desc" } },
            take: 1
        },
        unit: {
            select: {
                code: true
            }
        }
    }
} satisfies MyPrisma.CourseDefaultArgs;

type PrismaCoursePayload = MyPrisma.CourseGetPayload<
    typeof prismaCourseFieldSelection
>;

function buildCourseEntity(
    course: PrismaCoursePayload
): z.infer<typeof IO.schema> {
    const { unit, catalogCourses, containment, ...rest } = course;
    const containedIn = (containment?.groups ?? [])
        .map((group) => ({
            all: [...group.members].sort(
                (left, right) =>
                    left.courseId - right.courseId ||
                    Number(left.prerequisiteOnly) -
                        Number(right.prerequisiteOnly)
            )
        }))
        .sort((left, right) =>
            JSON.stringify(left.all).localeCompare(JSON.stringify(right.all))
        );
    return {
        ...rest,
        prefix: rest.code.slice(0, 2).toUpperCase(),
        unitCode: unit?.code ?? null,
        containedIn,
        latestCatalogCourse: catalogCourses[0]
            ? catalogCourseEntity.build(catalogCourses[0])
            : null
    };
}

export default {
    selection: prismaCourseFieldSelection,
    build: buildCourseEntity
};
