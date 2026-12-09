import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
    readSnapshotManifest,
    snapshotComponentPaths
} from "../src/snapshots.js";

test("modo flexível lê artefatos parciais preservando hash e componentes obrigatórios", async () => {
    const directory = await mkdtemp(join(tmpdir(), "flexible-snapshot-"));
    const bytes = Buffer.from('{"data":{"catalogs":[]}}');
    const manifest = {
        protocol: "pomi.catalog-disciplines.snapshot",
        version: 2,
        snapshotId: randomUUID(),
        partition: { year: 1998 },
        status: "PARTIAL" as const,
        components: {
            catalog: {
                status: "FAILED" as const,
                path: "catalog.json",
                sha256: createHash("sha256").update(bytes).digest("hex"),
                schemaVersion: 2,
                records: 0
            }
        }
    };
    try {
        await writeFile(join(directory, "catalog.json"), bytes);
        await writeFile(
            join(directory, "manifest.json"),
            JSON.stringify(manifest)
        );
        const options = {
            protocol: manifest.protocol,
            version: 2,
            requiredComponents: ["catalog"]
        };
        await assert.rejects(
            readSnapshotManifest(directory, options),
            /incompatível/
        );
        const checked = await readSnapshotManifest(directory, {
            ...options,
            allowPartial: true
        });
        assert.equal(
            (
                await snapshotComponentPaths(directory, checked, {
                    allowPartial: true
                })
            ).get("catalog"),
            join(directory, "catalog.json")
        );
        await assert.rejects(
            readSnapshotManifest(directory, {
                ...options,
                requiredComponents: ["catalog", "relationships"],
                allowPartial: true
            }),
            /obrigatório incompleto/
        );
        await writeFile(join(directory, "catalog.json"), "alterado");
        await assert.rejects(
            snapshotComponentPaths(directory, checked, { allowPartial: true }),
            /Hash inválido/
        );
        checked.components.catalog.path = "../catalog.json";
        await assert.rejects(
            snapshotComponentPaths(directory, checked, { allowPartial: true }),
            /Caminho inválido/
        );
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
