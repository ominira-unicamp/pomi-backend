import { createHash } from "node:crypto";
import { z } from "zod";
import { normalizeCourseCode } from "./course-code.js";

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const meeting = z.object({
    weekday: z.enum([
        "Segunda",
        "Terça",
        "Quarta",
        "Quinta",
        "Sexta",
        "Sábado",
        "Domingo"
    ]),
    time: z
        .object({ start: clock, end: clock })
        .refine((time) => time.start < time.end),
    room: z.string()
});
const course = z.object({
    code: z
        .string()
        .regex(/^[A-Z]{1,3}\s?\d{3,4}$/)
        .transform(normalizeCourseCode),
    name: z.string().trim().min(1),
    credits: z.number().int().min(0).max(2147483647),
    classes: z.array(
        z.object({
            name: z.string().trim().min(1),
            professors: z.array(z.string().trim().min(1)),
            classes: z.array(meeting),
            reservations: z.array(z.number().int().nonnegative())
        })
    )
});
const partitionSchema = z.object({
    year: z.number().int().min(1900).max(3000),
    semester: z.union([z.literal(1), z.literal(2)]),
    institutes: z
        .array(
            z.object({
                code: z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/),
                name: z.string().trim().min(1),
                courses: z.array(course),
                coverage: z.object({
                    discovered: z.array(
                        z.object({
                            code: course.shape.code,
                            url: z.string().url()
                        })
                    ),
                    collected: z.array(course.shape.code),
                    rejected: z.array(z.string()),
                    emptyConfirmed: z.boolean()
                })
            })
        )
        .length(1)
});
export type AcademicPartition = z.infer<typeof partitionSchema>;

export function validateAcademicPartition(input: unknown): AcademicPartition {
    const data = partitionSchema.parse(input);
    const institute = data.institutes[0];
    const coverage = institute.coverage;
    const expected = coverage.discovered.map((entry) => entry.code).sort();
    const collected = [...coverage.collected].sort();
    const actual = institute.courses.map((entry) => entry.code).sort();
    if (
        coverage.rejected.length ||
        new Set(expected).size !== expected.length ||
        JSON.stringify(expected) !== JSON.stringify(collected) ||
        JSON.stringify(expected) !== JSON.stringify(actual) ||
        (!expected.length && !coverage.emptyConfirmed)
    )
        throw new Error("Cobertura acadêmica incompleta ou conflitante");
    for (const item of institute.courses)
        if (
            new Set(item.classes.map((entry) => entry.name)).size !==
            item.classes.length
        )
            throw new Error(`Turmas duplicadas: ${item.code}`);
    return data;
}

export function academicStateHash(value: unknown): string {
    return createHash("sha256")
        .update(JSON.stringify(canonical(value)))
        .digest("hex");
}

function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object")
        return Object.fromEntries(
            Object.entries(value)
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([key, item]) => [key, canonical(item)])
        );
    return value;
}
