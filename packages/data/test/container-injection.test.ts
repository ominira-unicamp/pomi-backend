import assert from "node:assert/strict";
import test from "node:test";

import { createDataContainer } from "#/Container.js";

test("resolves services with the Prisma dependency from the cradle", () => {
    const container = createDataContainer(
        {
            databaseUrl: "postgresql://test",
            nodeEnv: "test",
            responseCacheEnabled: false,
            responseCacheInitialMiB: 192,
            responseCacheMaxMiB: 512,
            port: 3000
        },
        {} as never
    );

    const scope = container.createScope();

    const cache = scope.cradle.publicResponseCache;
    assert.equal(cache, container.createScope().cradle.publicResponseCache);
    cache.dispose();
    assert.equal(typeof scope.cradle.courseService.list, "function");
    assert.equal(typeof scope.cradle.catalogProgramService.list, "function");
    assert.equal(typeof scope.cradle.exchangeNoticeService.list, "function");
    assert.equal(typeof scope.cradle.exchangePlaceService.list, "function");
    assert.equal(
        typeof scope.cradle.zodIds.course.exists.safeParse,
        "function"
    );
});
