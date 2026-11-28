import {
    equalityOperators,
    filterDefinition,
    resourceFilterSchema
} from "@pomi/api-core";

export const legacyCourseFilterDefinitions = {
    "catalogYear": filterDefinition.integer(),
    "code": filterDefinition.code(),
    "credits": filterDefinition.integer({
        minimum: 0,
        operators: ["eq", "ne", "gt", "gte", "lt", "lte", "in"]
    }),
    "tagId": filterDefinition.id({ positive: true }),
    "unit.code": filterDefinition.code({ operators: equalityOperators }),
    "unit.id": filterDefinition.id({ positive: true })
};
export type LegacyCourseFilterName = keyof typeof legacyCourseFilterDefinitions;
export const courseFilterSchema = resourceFilterSchema(
    legacyCourseFilterDefinitions,
    "courses",
    "Course filters"
);
