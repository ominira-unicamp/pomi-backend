import z from "zod";

import IO from "#/modules/academic/course/Course.contract.js";
import { MyPrisma } from "@pomi/db";

const prismaCourseFieldSelection = {
    include: {
        containment: {
            select: {
                groups: {
                    select: {
                        members: {
                            select: {
                                courseId: true,
                                prerequisiteOnly: true,
                                course: { select: { code: true } }
                            }
                        }
                    }
                }
            }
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
    const { unit, containment, ...rest } = course;
    const containedIn = (containment?.groups ?? [])
        .map((group) => ({
            all: group.members
                .map(({ courseId, prerequisiteOnly, course }) => ({
                    courseId,
                    courseCode: course.code,
                    prerequisiteOnly
                }))
                .sort(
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
        containedIn
    };
}

export default {
    selection: prismaCourseFieldSelection,
    build: buildCourseEntity
};
