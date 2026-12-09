import {
    createResponseCacheMetrics,
    type EndpointExecution,
    type EndpointExecutor,
    type SerializedJsonResponse
} from "@pomi/api-core";
import { createHash } from "node:crypto";
import {
    CacheMemoryBudget,
    MiB,
    readCacheMemory,
    type CacheMemory
} from "./CacheMemory.js";
import type { CacheResource, CacheRevisions } from "./CacheRevisions.js";

const routes: Record<string, CacheResource> = {
    "/courses": "courses",
    "/catalog-courses": "catalog-courses",
    "/catalog-program": "catalog-programs"
};
type Entry = {
    response: SerializedJsonResponse;
    resource: CacheResource;
    bytes: number;
    accessed: number;
};
type Input = Parameters<EndpointExecutor>[0];

export function canonicalCacheInput(value: unknown): string {
    if (Array.isArray(value))
        return `[${value.map(canonicalCacheInput).join(",")}]`;
    if (value !== null && typeof value === "object")
        return `{${Object.entries(value)
            .filter(([, entry]) => entry !== undefined)
            .sort(([left], [right]) =>
                left < right ? -1 : left > right ? 1 : 0
            )
            .map(
                ([key, entry]) =>
                    `${JSON.stringify(key)}:${canonicalCacheInput(entry)}`
            )
            .join(",")}}`;
    return JSON.stringify(value) ?? "null";
}

export class PublicResponseCache {
    private readonly entries = new Map<string, Entry>();
    private readonly pending = new Map<string, Promise<EndpointExecution>>();
    private readonly budget: CacheMemoryBudget;
    private readonly telemetry;
    private retained = 0;
    private revisions: CacheRevisions | undefined;
    private timer: ReturnType<typeof setInterval> | undefined;
    private sampling = false;
    private demand = false;
    private disposed = false;
    private lastMemoryRead = -Infinity;
    private readonly now: () => number;

    constructor(
        private readonly options: {
            enabled: boolean;
            maximumBytes?: number;
            initialBytes?: number;
            maxEntryBytes?: number;
            maxEntries?: number;
            idleMs?: number;
            readRevisions: (force?: boolean) => Promise<CacheRevisions>;
            readMemory?: () => Promise<CacheMemory>;
            now?: () => number;
        }
    ) {
        this.now = options.now ?? (() => performance.now());
        this.budget = new CacheMemoryBudget(
            options.maximumBytes ?? 256 * MiB,
            options.initialBytes
        );
        this.telemetry = createResponseCacheMetrics(() => this.state());
    }

    state() {
        return {
            bytes: this.retained,
            budget: this.budget.budget,
            entries: this.entries.size,
            pending: this.pending.size,
            rss: process.memoryUsage.rss(),
            admitting: this.budget.admitting
        };
    }

    start() {
        if (!this.options.enabled || this.timer || this.disposed) return;
        void this.sampleMemory();
        this.timer = setInterval(() => {
            void this.sampleMemory();
        }, 5_000);
        this.timer.unref();
    }

    dispose() {
        this.disposed = true;
        if (this.timer) clearInterval(this.timer);
        this.clear("shutdown");
        this.telemetry.dispose();
    }

    async sampleMemory() {
        if (this.sampling || this.disposed) return;
        this.sampling = true;
        try {
            let memory: CacheMemory | undefined;
            try {
                memory = await (this.options.readMemory ?? readCacheMemory)();
            } catch {
                memory = undefined;
            }
            if (this.disposed) return;
            this.lastMemoryRead = this.now();
            this.budget.evaluate(
                memory,
                this.retained,
                this.demand,
                this.now()
            );
            this.demand = false;
            this.prune();
        } finally {
            this.sampling = false;
        }
    }

    readonly execute: EndpointExecutor = async (input) => {
        const resource = routes[input.path];
        if (
            !this.options.enabled ||
            this.disposed ||
            input.method !== "get" ||
            !resource
        )
            return input.execute();
        this.start();
        const route = input.path;
        let revisions: CacheRevisions;
        try {
            revisions = await this.options.readRevisions();
        } catch {
            this.telemetry.record(route, "bypass", "revision_unavailable");
            return input.execute();
        }
        this.synchronize(revisions);
        const key = canonicalCacheInput(["1", input.operationId, input.input]);
        if (Buffer.byteLength(key) > 8192) {
            this.telemetry.record(route, "bypass", "key_size");
            return input.execute();
        }
        this.prune();
        const entry = this.entries.get(key);
        if (entry) {
            entry.accessed = this.now();
            this.entries.delete(key);
            this.entries.set(key, entry);
            this.telemetry.record(route, "hit");
            return entry.response;
        }
        const pendingKey = canonicalCacheInput([
            key,
            revisions.epoch,
            revisions.tokens[resource]
        ]);
        const shared = this.pending.get(pendingKey);
        if (shared) {
            this.telemetry.record(route, "wait");
            const result = await shared;
            return "kind" in result ? result : input.execute();
        }
        this.telemetry.record(route, "miss");
        if (!this.admitting() || this.pending.size >= 64) {
            this.telemetry.record(route, "bypass", "admission_suspended");
            return input.execute();
        }
        const promise = this.load(input, resource, key);
        this.pending.set(pendingKey, promise);
        try {
            return await promise;
        } finally {
            if (this.pending.get(pendingKey) === promise)
                this.pending.delete(pendingKey);
        }
    };

    private async load(
        input: Input,
        resource: CacheResource,
        key: string
    ): Promise<EndpointExecution> {
        let before: CacheRevisions;
        try {
            before = await this.options.readRevisions(true);
        } catch {
            this.telemetry.record(input.path, "bypass", "revision_unavailable");
            return input.execute();
        }
        this.synchronize(before);
        const response = await input.execute(new AbortController().signal);
        if (response.status !== 200 || response.effects?.length) {
            this.telemetry.record(input.path, "rejected", "response");
            return response;
        }
        const body = input.serialize(response.body);
        const prepared: SerializedJsonResponse = {
            kind: "serialized-json",
            body,
            etag: `W/"${createHash("sha256").update(body).digest("hex")}"`
        };
        const bytes = body.byteLength + Buffer.byteLength(key) * 2 + 512;
        if (body.byteLength > (this.options.maxEntryBytes ?? 4 * MiB)) {
            this.telemetry.record(input.path, "rejected", "entry_size");
            return prepared;
        }
        let after: CacheRevisions;
        try {
            after = await this.options.readRevisions(true);
        } catch {
            this.telemetry.record(
                input.path,
                "rejected",
                "revision_unavailable"
            );
            return prepared;
        }
        this.synchronize(after);
        if (
            before.epoch !== after.epoch ||
            before.tokens[resource] !== after.tokens[resource]
        ) {
            this.telemetry.record(input.path, "rejected", "revision_changed");
            return prepared;
        }
        if (!this.admitting() || bytes > this.budget.budget) {
            this.demand = true;
            this.telemetry.record(input.path, "rejected", "budget");
            return prepared;
        }
        this.remove(key, "replaced");
        while (
            this.entries.size &&
            (this.retained + bytes > this.budget.budget ||
                this.entries.size >= (this.options.maxEntries ?? 2048))
        ) {
            this.demand = true;
            this.remove(this.entries.keys().next().value!, "capacity");
        }
        this.entries.set(key, {
            response: prepared,
            resource,
            bytes,
            accessed: this.now()
        });
        this.retained += bytes;
        this.telemetry.record(input.path, "admitted");
        return prepared;
    }

    private admitting() {
        return (
            !this.disposed &&
            this.budget.admitting &&
            this.now() - this.lastMemoryRead <= 10_000
        );
    }

    private synchronize(next: CacheRevisions) {
        if (this.revisions) {
            if (this.revisions.epoch !== next.epoch) this.clear("epoch");
            else
                for (const [key, entry] of this.entries) {
                    if (
                        this.revisions.tokens[entry.resource] !==
                        next.tokens[entry.resource]
                    )
                        this.remove(key, "revision");
                }
        }
        this.revisions = next;
    }

    private prune() {
        for (const [key, entry] of this.entries) {
            if (this.now() - entry.accessed >= (this.options.idleMs ?? 600_000))
                this.remove(key, "idle");
        }
        while (this.retained > this.budget.budget && this.entries.size)
            this.remove(this.entries.keys().next().value!, "memory");
    }

    private remove(key: string, reason: string) {
        const entry = this.entries.get(key);
        if (!entry) return;
        this.retained -= entry.bytes;
        this.entries.delete(key);
        this.telemetry.record(
            Object.keys(routes).find(
                (route) => routes[route] === entry.resource
            )!,
            "evicted",
            reason
        );
    }

    private clear(reason: string) {
        for (const key of this.entries.keys()) this.remove(key, reason);
    }
}
