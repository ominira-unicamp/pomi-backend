import { MiB } from "#/cache/CacheMemory.js";
import { PublicResponseCache } from "#/cache/PublicResponseCache.js";
import { loadDataConfig } from "#/Config.js";
import { createDataContainer, dataScopeMiddleware } from "#/Container.js";
import { dataControllers } from "#/Controllers.js";
import { coursePagination } from "#/modules/academic/course/Course.contract.js";
import {
    createBaseApplication,
    errorHandler,
    resolvePagination
} from "@pomi/api-core";
import type { DatabaseClient } from "@pomi/db";
import { asValue } from "awilix";
import assert from "node:assert/strict";
import { get } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

async function fixture(t: test.TestContext, enabled: boolean, large = false) {
    let now = 0;
    let calls = 0;
    const cache = new PublicResponseCache({
        enabled,
        now: () => now,
        readMemory: async () => ({ available: 1024 * MiB, some: 0, full: 0 }),
        readRevisions: async () => ({
            epoch: "epoch",
            tokens: {
                "courses": "1",
                "catalog-courses": "1",
                "catalog-programs": "1"
            }
        })
    });
    await cache.sampleMemory();
    now = 60_000;
    await cache.sampleMemory();
    const container = createDataContainer(
        loadDataConfig({ DATABASE_URL: "postgresql://localhost/pomi_test" }),
        {} as DatabaseClient
    );
    const courseService = {
        list: async (query: Parameters<typeof resolvePagination>[0]) => {
            calls++;
            return {
                items: [
                    {
                        id: 1,
                        name: large ? "x".repeat(2_555_648) : "ação <>&",
                        code: "MA111",
                        credits: 4
                    }
                ],
                total: 1,
                pagination: resolvePagination(query, coursePagination)
            };
        }
    };
    container.register({
        publicResponseCache: asValue(cache),
        courseService: asValue(courseService as never)
    });
    const app = createBaseApplication({
        serviceName: "cache-test",
        corsOrigins: "https://one.test,https://two.test",
        queryParser: "structured"
    });
    app.set("json escape", true);
    app.use(dataScopeMiddleware(container));
    app.use(dataControllers.authRegistry.middleware());
    app.use(dataControllers.router);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
    });
    t.after(async () => {
        cache.dispose();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        cache,
        calls: () => calls
    };
}

test("real HTTP preserves the JSON body, validation, pagination, CORS and per-request headers", async (t) => {
    const cached = await fixture(t, true);
    const uncached = await fixture(t, false);
    const path = "/courses?page=1&pageSize=1000";
    const first = await fetch(cached.url + path, {
        headers: { "Origin": "https://one.test", "x-request-id": "first" }
    });
    const firstBody = await first.text();
    const baseline = await fetch(uncached.url + path);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-pomi-cache"), "miss");
    assert.match(first.headers.get("server-timing")!, /cache_total;dur=/);
    assert.equal(
        first.headers.get("content-type"),
        baseline.headers.get("content-type")
    );
    assert.equal(firstBody, await baseline.text());
    assert.ok(firstBody.includes("\\u003c"));
    const second = await fetch(cached.url + path, {
        headers: { "Origin": "https://two.test", "x-request-id": "second" }
    });
    assert.equal(await second.text(), firstBody);
    assert.equal(second.headers.get("x-pomi-cache"), "hit");
    assert.equal(
        second.headers.get("access-control-allow-origin"),
        "https://two.test"
    );
    assert.equal(
        first.headers.get("access-control-allow-origin"),
        "https://one.test"
    );
    assert.equal(first.headers.get("x-request-id"), "first");
    assert.equal(second.headers.get("x-request-id"), "second");
    assert.equal(
        second.headers.get("content-length"),
        String(Buffer.byteLength(firstBody))
    );
    assert.equal(cached.calls(), 1);
    const conditional = await new Promise<{
        status: number | undefined;
        cache: string | string[] | undefined;
        body: string;
    }>((resolve, reject) => {
        get(
            cached.url + path,
            { headers: { "if-none-match": first.headers.get("etag")! } },
            (response) => {
                let body = "";
                response.setEncoding("utf8");
                response.on("data", (chunk) => {
                    body += chunk;
                });
                response.on("end", () =>
                    resolve({
                        status: response.statusCode,
                        body,
                        cache: response.headers["x-pomi-cache"]
                    })
                );
                response.on("error", reject);
            }
        ).on("error", reject);
    });
    assert.equal(conditional.status, 304);
    assert.equal(conditional.cache, "hit");
    assert.equal(conditional.body, "");
    assert.equal(cached.calls(), 1);
    const invalid = await fetch(cached.url + "/courses?page=0");
    assert.equal(invalid.status, 400);
    assert.equal(cached.calls(), 1);
    const unsupported = await fetch(cached.url + "/courses?filter[unknown]=x");
    assert.equal(unsupported.status, 400);
    const filtered = await fetch(
        cached.url + "/courses?page=1&pageSize=1000&filter[code]=MA111"
    );
    assert.equal(filtered.status, 200);
    await filtered.text();
    assert.equal(cached.calls(), 2);
    assert.equal(cached.cache.state().entries, 2);
    const denied = await fetch(cached.url + "/courses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
    });
    assert.ok([401, 503].includes(denied.status));
    assert.equal(cached.calls(), 2);
});

test("real HTTP reuses multi-megabyte UTF-8 responses without Buffer JSON expansion", async (t) => {
    const cached = await fixture(t, true, true);
    const first = await fetch(cached.url + "/courses?page=1&pageSize=1000");
    const original = await first.text();
    assert.ok(Buffer.byteLength(original) > 2_555_648);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-pomi-cache"), "miss");
    assert.match(first.headers.get("server-timing")!, /cache_total;dur=/);
    const second = await fetch(cached.url + "/courses?page=1&pageSize=1000");
    assert.equal(second.status, 200);
    assert.equal(await second.text(), original);
    assert.equal(
        second.headers.get("content-length"),
        String(Buffer.byteLength(original))
    );
    assert.equal(cached.calls(), 1);
    assert.ok(cached.cache.state().bytes > 2_555_648);
});

test("real HTTP honors no-cache and no-store without replacing a cached response", async (t) => {
    const cached = await fixture(t, true);
    const path = "/courses?page=1&pageSize=1000";
    const first = await fetch(cached.url + path);
    const body = await first.text();
    const direct = await fetch(cached.url + path, {
        headers: { "Cache-Control": "no-cache, no-store" }
    });
    assert.equal(direct.status, 200);
    assert.equal(direct.headers.get("x-pomi-cache"), "bypass");
    assert.match(direct.headers.get("server-timing")!, /cache_build;dur=/);
    assert.equal(await direct.text(), body);
    assert.equal(cached.calls(), 2);
    const hit = await fetch(cached.url + path);
    assert.equal(hit.headers.get("x-pomi-cache"), "hit");
    await hit.text();
    assert.equal(cached.calls(), 2);
    const unstored = await fetch(cached.url + "/courses?page=2&pageSize=1000", {
        headers: { "Cache-Control": "no-store" }
    });
    assert.equal(unstored.headers.get("x-pomi-cache"), "bypass");
    await unstored.text();
    const miss = await fetch(cached.url + "/courses?page=2&pageSize=1000");
    assert.equal(miss.headers.get("x-pomi-cache"), "miss");
    await miss.text();
    assert.equal(cached.calls(), 4);
});
