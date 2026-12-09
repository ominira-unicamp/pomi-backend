import { loadDataConfig } from "#/Config.js";
import assert from "node:assert/strict";
import test from "node:test";

test("response cache activation is explicit and memory ceiling is validated", () => {
    const base = { DATABASE_URL: "postgresql://localhost/pomi_test" };
    assert.equal(loadDataConfig(base).responseCacheEnabled, false);
    assert.equal(loadDataConfig(base).responseCacheMaxMiB, 256);
    const enabled = loadDataConfig({
        ...base,
        POMI_DATA_RESPONSE_CACHE_ENABLED: "true",
        POMI_DATA_RESPONSE_CACHE_MAX_MIB: "128"
    });
    assert.equal(enabled.responseCacheEnabled, true);
    assert.equal(enabled.responseCacheMaxMiB, 128);
    for (const value of ["0", "-1", "NaN", "1.2", "4097"])
        assert.throws(() =>
            loadDataConfig({ ...base, POMI_DATA_RESPONSE_CACHE_MAX_MIB: value })
        );
    assert.throws(() =>
        loadDataConfig({ ...base, POMI_DATA_RESPONSE_CACHE_ENABLED: "yes" })
    );
});
