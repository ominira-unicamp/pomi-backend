import type { Filter, FilterExpression } from "@pomi/api-core";
import type { MyPrisma } from "@pomi/db";
import { courseWorkloadFields } from "./CatalogCourse.filters.js";

type Where = MyPrisma.CatalogCourseWhereInput;
type ItemWhere = MyPrisma.CatalogCoursePrerequisiteItemWhereInput;

function scalar(expression: FilterExpression) {
    const values = expression.values.map((value) =>
        expression.operator === "isNull" ||
        expression.path.at(-1) === "finalExam"
            ? value === "true"
            : value
    );
    const operator = expression.operator;
    if (operator === "isNull")
        return values[0] === true ? { equals: null } : { not: null };
    const key =
        operator === "eq" ? "equals" : operator === "ne" ? "not" : operator;
    return { [key]: ["in", "notIn"].includes(operator) ? values : values[0] };
}

function prerequisite(expressions: Filter): Where {
    const course = expressions[0].path[3] === "course";
    const predicates: ItemWhere[] = expressions.map((expression) => {
        const path = expression.path.slice(4).join(".");
        const value = scalar(expression);
        if (path === "courseCode")
            return { course: { code: value } } as ItemWhere;
        const field =
            path === "type"
                ? "specialRequirementType"
                : path === "progressionCoefficient.value"
                  ? "specialRequirementValue"
                  : path;
        return { [field]: value } as ItemWhere;
    });
    predicates.push(
        course
            ? { fulfillment: { not: null }, specialRequirementType: null }
            : {
                  fulfillment: null,
                  courseId: null,
                  specialRequirementType: { not: null }
              }
    );
    const group = { items: { some: { AND: predicates } } };
    return {
        prerequisites:
            expressions[0].path[1] === "none"
                ? { none: group }
                : { some: group }
    };
}

export function catalogCourseExtendedWhere(filter: Filter): Where[] {
    const result: Where[] = [];
    const predicates = new Map<string, Filter>();
    for (const expression of filter) {
        const path = expression.path.join(".");
        if (expression.path[0] === "prerequisites") {
            const key = expression.path.slice(0, 3).join(".");
            const group = predicates.get(key) ?? [];
            group.push(expression);
            predicates.set(key, group);
        } else if (path === "hasPrerequisites") {
            const group = { items: { some: {} } };
            result.push({
                prerequisites:
                    expression.values[0] === "true"
                        ? { some: group }
                        : { none: group }
            });
        } else if (path === "catalogYear") {
            result.push({ catalog: { year: scalar(expression) } } as Where);
        } else if (
            expression.path[0] === "workload" &&
            courseWorkloadFields.includes(
                expression.path[1] as (typeof courseWorkloadFields)[number]
            )
        ) {
            result.push({ [expression.path[1]]: scalar(expression) } as Where);
        } else {
            result.push({ [path]: scalar(expression) } as Where);
        }
    }
    result.push(...[...predicates.values()].map(prerequisite));
    return result;
}
