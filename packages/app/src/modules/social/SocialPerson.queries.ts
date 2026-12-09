import type { MyPrisma } from "@pomi/db";
export const personSelection = {
    id: true,
    publicId: true,
    name: true,
    avatarMediaId: true,
    publicProfileEnabled: true,
    publicDisplayName: true,
    publicBio: true,
    currentCoursesVisibility: true,
    student: {
        select: {
            entryYear: true,
            program: { select: { code: true, name: true } },
            specialization: { select: { code: true, name: true } }
        }
    },
    tagInterests: {
        include: { tag: { select: { id: true, name: true } } }
    },
    courseAttempts: {
        where: { status: "ENROLLED" },
        select: {
            course: { select: { code: true, name: true } },
            class: {
                select: {
                    code: true,
                    classSchedules: {
                        where: { isActive: true },
                        select: {
                            id: true,
                            dayOfWeek: true,
                            start: true,
                            end: true,
                            room: { select: { code: true } }
                        }
                    }
                }
            }
        }
    }
} as const;

export type SelectedPerson = MyPrisma.UserGetPayload<{
    select: typeof personSelection;
}>;

export const activeIdentity = {
    principal: {
        identities: { some: { status: "ACTIVE" as const } }
    }
};
