import IO from "#/modules/academic/course/Course.contract.js";
import { createCourseService } from "#/modules/academic/course/Course.service.js";
import { createDatabaseClient } from "@pomi/db";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.POMI_DATA_TEST_DATABASE_URL;
test(
    "Course preserva continências em detalhe, paginação e filtro histórico de catálogo",
    { skip: !databaseUrl },
    async () => {
        assert.match(new URL(databaseUrl!).pathname, /_test$/);
        const prisma = createDatabaseClient(databaseUrl!);
        const service = createCourseService({ prisma });
        const prefix = `CONT${randomUUID()}`;
        const courses = await prisma.course.createManyAndReturn({
            data: ["A", "B", "C", "D"].map((suffix) => ({
                code: prefix + suffix,
                name: suffix,
                credits: 4
            }))
        });
        const byCode = new Map(courses.map((course) => [course.code, course]));
        const [a, b, c, d] = ["A", "B", "C", "D"].map(
            (suffix) => byCode.get(prefix + suffix)!
        );
        const year = randomInt(10000, 1000000);
        const catalog = await prisma.catalog.create({ data: { year } });
        try {
            await prisma.catalogCourse.create({
                data: { catalogId: catalog.id, courseId: a.id, name: a.name }
            });
            await prisma.courseContainment.create({
                data: {
                    courseId: a.id,
                    groups: {
                        create: [
                            {
                                members: {
                                    create: [
                                        {
                                            courseId: b.id,
                                            prerequisiteOnly: false
                                        },
                                        {
                                            courseId: c.id,
                                            prerequisiteOnly: false
                                        }
                                    ]
                                }
                            },
                            {
                                members: {
                                    create: [
                                        {
                                            courseId: d.id,
                                            prerequisiteOnly: true
                                        }
                                    ]
                                }
                            }
                        ]
                    }
                }
            });
            const detail = await service.getById(a.id);
            assert.ok(detail.isOk());
            if (!detail.isOk()) return;
            IO.schema.parse(detail.value);
            assert.equal(detail.value.containedIn.length, 2);
            assert.deepEqual(
                detail.value.containedIn
                    .flatMap((group) => group.all)
                    .map((member) => [member.courseId, member.courseCode])
                    .sort(),
                [b, c, d].map((course) => [course.id, course.code]).sort()
            );
            assert.equal(
                detail.value.containedIn.flatMap((group) => group.all).length,
                3
            );
            const query = IO.list.request.parse({
                query: {
                    filter: { code: { in: [a.code, b.code] } },
                    page: 1,
                    pageSize: 1,
                    sort: "code:asc"
                }
            }).query;
            const paged = await service.list(query);
            assert.equal(paged.total, 2);
            assert.deepEqual(paged.items, [detail.value]);
            const next = await service.list({ ...query, page: 2 });
            assert.deepEqual(next.items[0].containedIn, []);
            const all = await service.list(
                IO.list.request.parse({
                    query: { filter: { code: { in: [a.code, b.code] } } }
                }).query
            );
            assert.equal(all.items.length, 2);
            assert.deepEqual(
                all.items.find((course) => course.id === a.id)!.containedIn,
                detail.value.containedIn
            );
            const specialized = await service.list(
                IO.list.request.parse({
                    query: {
                        filter: { catalogYear: String(year) }
                    }
                }).query
            );
            assert.deepEqual(specialized.items, [detail.value]);
            const absent = await service.getById(-1);
            assert.ok(absent.isErr());
        } finally {
            await prisma.courseContainment.deleteMany({
                where: { courseId: { in: courses.map((course) => course.id) } }
            });
            await prisma.catalog.delete({ where: { id: catalog.id } });
            await prisma.course.deleteMany({
                where: { id: { in: courses.map((course) => course.id) } }
            });
            await prisma.$disconnect();
        }
    }
);
