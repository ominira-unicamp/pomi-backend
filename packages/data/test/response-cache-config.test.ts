import { loadDataConfig } from "#/Config.js";
import assert from "node:assert/strict";
import test from "node:test";

test("response cache activation is explicit and memory ceiling is validated", () => {
    const base = { DATABASE_URL: "postgresql://localhost/pomi_test" };
    assert.equal(loadDataConfig(base).responseCacheEnabled, false);
    assert.equal(loadDataConfig(base).responseCacheMaxMiB, 512);
    assert.equal(loadDataConfig(base).responseCacheInitialMiB, 192);
    const enabled = loadDataConfig({
        ...base,
        POMI_DATA_RESPONSE_CACHE_ENABLED: "true",
        POMI_DATA_RESPONSE_CACHE_INITIAL_MIB: "96",
        POMI_DATA_RESPONSE_CACHE_MAX_MIB: "128"
    });
    assert.equal(enabled.responseCacheEnabled, true);
    assert.equal(enabled.responseCacheInitialMiB, 96);
    assert.equal(enabled.responseCacheMaxMiB, 128);
    for (const value of ["0", "-1", "NaN", "1.2", "4097"]) {
        for (const variable of [
            "POMI_DATA_RESPONSE_CACHE_INITIAL_MIB",
            "POMI_DATA_RESPONSE_CACHE_MAX_MIB"
        ]) {
            assert.throws(() => loadDataConfig({ ...base, [variable]: value }));
        }
    }
    assert.throws(() =>
        loadDataConfig({ ...base, POMI_DATA_RESPONSE_CACHE_ENABLED: "yes" })
    );
});
