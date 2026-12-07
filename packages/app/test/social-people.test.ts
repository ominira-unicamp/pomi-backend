import assert from "node:assert/strict";
import test from "node:test";

process.env.DISABLED_AUTH = "true";

test("student social directory lists every active public profile without a query", async () => {
    const { createSocialPeopleService } =
        await import("#/modules/social/people/SocialPeople.service.js");
    let where: unknown;
    const service = createSocialPeopleService({
        prisma: {
            user: {
                findMany: async (input: { where: unknown }) => {
                    where = input.where;
                    return [];
                },
                count: async () => 0
            }
        }
    } as never);

    const result = await service.listPeople(7, { page: 1, pageSize: 20 });

    assert.deepEqual(where, {
        id: { not: 7 },
        publicProfileEnabled: true,
        principal: {
            identities: { some: { status: "ACTIVE" } }
        }
    });
    assert.deepEqual(result.items, []);
});

test("student social current course visibility follows public and friendship access", async () => {
    const { createSocialPeopleService } =
        await import("#/modules/social/people/SocialPeople.service.js");
    const student = {
        id: 8,
        publicId: "a375fdb0-45d9-4a79-8415-89fcb64157b6",
        name: "Ada Lovelace",
        publicProfileEnabled: true,
        publicDisplayName: null,
        publicBio: null,
        currentCoursesVisibility: "FRIENDS" as const,
        entryYear: 2026,
        tagInterests: [],
        courseAttempts: [
            {
                course: { code: "MC102", name: "Algoritmos e Programação" },
                class: {
                    code: "A",
                    classSchedules: [
                        {
                            id: 31,
                            dayOfWeek: "MONDAY" as const,
                            start: "08:00",
                            end: "10:00",
                            room: { code: "CB02" }
                        }
                    ]
                }
            }
        ],
        program: null,
        specialization: null
    };
    let friendship: { id: number } | null = null;
    const service = createSocialPeopleService({
        prisma: {
            user: { findFirst: async () => student },
            studentFriendship: {
                findFirst: async () => friendship
            }
        }
    } as never);

    const withoutFriendship = await service.getPerson(7, student.publicId);
    assert.equal(withoutFriendship.isOk(), true);
    assert.deepEqual(withoutFriendship._unsafeUnwrap().currentCourses, []);

    friendship = { id: 1 };
    const withFriendship = await service.getPerson(7, student.publicId);
    assert.deepEqual(withFriendship._unsafeUnwrap().currentCourses, [
        {
            courseCode: "MC102",
            courseName: "Algoritmos e Programação",
            classCode: "A",
            schedules: [
                {
                    id: 31,
                    dayOfWeek: "MONDAY",
                    start: "08:00",
                    end: "10:00",
                    roomCode: "CB02"
                }
            ]
        }
    ]);
});

test("directory normalizes each name term and applies visibility before pagination", async () => {
    const { createSocialPeopleService } =
        await import("#/modules/social/people/SocialPeople.service.js");
    let statement: { sql: string; values: unknown[] } | undefined;
    let selection: { where: unknown; skip: number; take: number } | undefined;
    let counted: unknown;
    const service = createSocialPeopleService({
        prisma: {
            $queryRaw: async (query: typeof statement) => {
                statement = query;
                return [{ id: 8 }];
            },
            user: {
                findMany: async (query: typeof selection) => {
                    selection = query;
                    return [];
                },
                count: async (query: { where: unknown }) => {
                    counted = query.where;
                    return 0;
                }
            }
        }
    } as never);
    await service.listPeople(7, { query: "João %_", page: 2, pageSize: 20 });
    assert.match(statement!.sql, /unaccent/);
    assert.deepEqual(statement!.values, ["João", "%_"]);
    assert.equal(selection!.skip, 20);
    assert.equal(selection!.take, 20);
    assert.deepEqual(selection!.where, {
        id: { not: 7 },
        AND: [{ id: { in: [8] } }],
        publicProfileEnabled: true,
        principal: { identities: { some: { status: "ACTIVE" } } }
    });
    assert.deepEqual(counted, selection!.where);
});
