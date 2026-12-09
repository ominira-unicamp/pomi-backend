import type { PrismaClient } from "@pomi/db";

export const cacheResources = [
    "courses",
    "catalog-courses",
    "catalog-programs"
] as const;
export type CacheResource = (typeof cacheResources)[number];
export type CacheRevisions = {
    epoch: string;
    tokens: Record<CacheResource, string>;
};

export function createCacheRevisionReader(
    prisma: PrismaClient,
    now = () => performance.now()
) {
    let cached: { at: number; value: CacheRevisions } | undefined;
    let pending: Promise<CacheRevisions> | undefined;
    let queue = Promise.resolve();
    return (force = false): Promise<CacheRevisions> => {
        if (!force && cached && now() - cached.at < 30_000)
            return Promise.resolve(cached.value);
        if (!force && pending) return pending;
        const read = queue.then(async () => {
            const at = now();
            try {
                const value = await prisma.$transaction(
                    async (tx) => {
                        const state =
                            await tx.dataRevisionState.findUniqueOrThrow({
                                where: { id: 1 }
                            });
                        if (!state.publicationsInitialized)
                            throw new Error("Data revisions not initialized");
                        const revisions =
                            await tx.dataResourceRevision.findMany({
                                where: {
                                    resource: { in: [...cacheResources] }
                                },
                                orderBy: [
                                    { resource: "asc" },
                                    { scopeId: "asc" }
                                ],
                                select: {
                                    resource: true,
                                    scopeId: true,
                                    revision: true
                                }
                            });
                        if (
                            !revisions.some(
                                (row) =>
                                    row.resource === "courses" &&
                                    row.scopeId === 0
                            )
                        )
                            throw new Error(
                                "Global course revision unavailable"
                            );
                        const token = (resource: CacheResource) =>
                            JSON.stringify(
                                revisions
                                    .filter((row) => row.resource === resource)
                                    .map((row) => [
                                        row.scopeId,
                                        row.revision.toString()
                                    ])
                            );
                        return {
                            epoch: state.datasetEpoch,
                            tokens: {
                                "courses": token("courses"),
                                "catalog-courses": token("catalog-courses"),
                                "catalog-programs": token("catalog-programs")
                            }
                        };
                    },
                    {
                        isolationLevel: "RepeatableRead",
                        timeout: 5_000,
                        maxWait: 2_000
                    }
                );
                cached = { at, value };
                return value;
            } catch (error) {
                cached = undefined;
                throw error;
            }
        });
        queue = read.then(
            () => undefined,
            () => undefined
        );
        pending = read;
        void read
            .finally(() => {
                if (pending === read) pending = undefined;
            })
            .catch(() => undefined);
        return read;
    };
}
