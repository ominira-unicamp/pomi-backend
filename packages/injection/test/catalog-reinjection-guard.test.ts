import assert from "node:assert/strict";
import test from "node:test";
import {
    assertCatalogPreview,
    catalogInputSha256
} from "../src/services/CatalogReinjectionGuard.js";

test("aceita preview somente para a mesma fonte e estado do banco", () => {
    const inputSha256 = catalogInputSha256({ year: 2026, credits: 0 });
    const databaseBeforeSha256 = "database-hash";
    const preview = {
        outcome: "preview",
        dryRun: true,
        inputSha256,
        databaseBeforeSha256
    };

    assert.doesNotThrow(() =>
        assertCatalogPreview(preview, inputSha256, databaseBeforeSha256)
    );
    assert.throws(() =>
        assertCatalogPreview(preview, "changed-source", databaseBeforeSha256)
    );
    assert.throws(() =>
        assertCatalogPreview(preview, inputSha256, "changed-database")
    );
});
