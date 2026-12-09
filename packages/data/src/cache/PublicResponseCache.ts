import {
    createResponseCacheMetrics,
    type EndpointDiagnostics,
    type EndpointExecution,
    type EndpointExecutor,
    type SerializedJsonResponse
} from "@pomi/api-core";
import { createHash } from "node:crypto";
import {
    CacheMemoryBudget,
    MiB,
    readCacheMemory,
    type CacheMemory,
    type CacheMemoryDecision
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
    private readonly initial = new Map<string, Entry>();
    private readonly protected = new Map<string, Entry>();
    private protectedBytes = 0;
    private readonly pending = new Map<string, Promise<EndpointExecution>>();
    private readonly budget: CacheMemoryBudget;
    private readonly telemetry;
    private retained = 0;
    private revisions: CacheRevisions | undefined;
    private timer: ReturnType<typeof setInterval> | undefined;
    private sampling = false;
    private disposed = false;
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
            logger?: {
                info: (
                    fields: Record<string, unknown>,
                    message: string
                ) => void;
            };
        }
    ) {
        this.now = options.now ?? (() => performance.now());
        this.budget = new CacheMemoryBudget(
            options.maximumBytes ?? 512 * MiB,
            options.initialBytes
        );
        this.telemetry = createResponseCacheMetrics(() => this.state());
    }

    state() {
        const queues = Object.values(routes).flatMap((resource) =>
            ["initial", "protected"].map((segment) => {
                const source =
                    segment === "initial" ? this.initial : this.protected;
                const entries = [...source.values()].filter(
                    (entry) => entry.resource === resource
                );
                return {
                    resource,
                    segment,
                    bytes: entries.reduce(
                        (total, entry) => total + entry.bytes,
                        0
                    ),
                    entries: entries.length
                };
            })
        );
        return {
            bytes: this.retained,
            budget: this.budget.budget,
            entries: this.entries.size,
            pending: this.pending.size,
            rss: process.memoryUsage.rss(),
            admitting: this.budget.canAdmit(this.now()),
            memory: this.budget.memoryState(this.now()),
            queues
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
            let errorCode: string | undefined;
            try {
                memory = await (this.options.readMemory ?? readCacheMemory)();
            } catch (error) {
                const code = (error as NodeJS.ErrnoException)?.code;
                errorCode =
                    typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)
                        ? code
                        : "UNAVAILABLE";
            }
            if (this.disposed) return;
            this.recordDecision(
                this.budget.evaluate(
                    memory,
                    this.retained,
                    this.now(),
                    errorCode
                )
            );
            this.prune();
        } finally {
            this.sampling = false;
        }
    }

    readonly execute: EndpointExecutor = async (input) => {
        if (input.method !== "get" || !routes[input.path])
            return input.execute();
        const started = this.now();
        const diagnostics: EndpointDiagnostics = {
            cache: "bypass",
            revisionMs: 0,
            buildMs: 0,
            waitMs: 0,
            totalMs: 0
        };
        try {
            return await this.lookup(input, diagnostics);
        } finally {
            diagnostics.totalMs = this.now() - started;
            input.report?.(diagnostics);
        }
    };

    private async lookup(
        input: Input,
        diagnostics: EndpointDiagnostics
    ): Promise<EndpointExecution> {
        const resource = routes[input.path];
        if (!this.options.enabled || this.disposed) {
            diagnostics.reason = this.disposed ? "disposed" : "disabled";
            return this.executeAction(input, diagnostics);
        }
        const header = input.request.headers?.["cache-control"];
        const directives =
            (Array.isArray(header) ? header.join(",") : (header ?? ""))
                .match(/(?:[^",]|"(?:\\.|[^"\\])*")+/g)
                ?.map((directive) => directive.trim().toLowerCase()) ?? [];
        if (directives.includes("no-cache"))
            return this.bypass(input, diagnostics, "request_no_cache");
        this.start();
        let revisions: CacheRevisions;
        try {
            revisions = await this.readRevisions(false, diagnostics);
        } catch {
            return this.bypass(input, diagnostics, "revision_unavailable");
        }
        this.synchronize(revisions);
        const key = canonicalCacheInput(["1", input.operationId, input.input]);
        if (Buffer.byteLength(key) > 8192)
            return this.bypass(input, diagnostics, "key_size");
        this.prune();
        const entry = this.entries.get(key);
        if (entry) {
            this.touch(key, entry);
            diagnostics.cache = "hit";
            this.telemetry.record(input.path, "hit");
            return entry.response;
        }
        if (directives.includes("no-store"))
            return this.bypass(input, diagnostics, "request_no_store");
        const pendingKey = canonicalCacheInput([
            key,
            revisions.epoch,
            revisions.tokens[resource]
        ]);
        const shared = this.pending.get(pendingKey);
        if (shared) {
            diagnostics.cache = "wait";
            this.telemetry.record(input.path, "wait");
            const start = this.now();
            let result: EndpointExecution;
            try {
                result = await shared;
            } finally {
                diagnostics.waitMs += this.now() - start;
            }
            return "kind" in result
                ? result
                : this.bypass(input, diagnostics, "unshareable_response");
        }
        this.telemetry.record(input.path, "miss");
        if (this.pending.size >= 64)
            return this.bypass(input, diagnostics, "pending_limit");
        diagnostics.cache = this.admitting() ? "miss" : "bypass";
        if (diagnostics.cache === "bypass") {
            diagnostics.reason = "admission_suspended";
            this.telemetry.record(input.path, "bypass", diagnostics.reason);
        }
        const promise = this.load(input, resource, key, diagnostics);
        this.pending.set(pendingKey, promise);
        try {
            return await promise;
        } finally {
            if (this.pending.get(pendingKey) === promise)
                this.pending.delete(pendingKey);
        }
    }

    private async executeAction(
        input: Input,
        diagnostics: EndpointDiagnostics,
        shared = false
    ) {
        const started = this.now();
        try {
            return await input.execute(
                shared ? new AbortController().signal : undefined
            );
        } finally {
            diagnostics.buildMs += this.now() - started;
        }
    }

    private bypass(
        input: Input,
        diagnostics: EndpointDiagnostics,
        reason: string
    ) {
        diagnostics.cache = "bypass";
        diagnostics.reason = reason;
        this.telemetry.record(input.path, "bypass", reason);
        return this.executeAction(input, diagnostics);
    }

    private async readRevisions(
        force: boolean,
        diagnostics: EndpointDiagnostics
    ) {
        const started = this.now();
        try {
            return await this.options.readRevisions(force);
        } finally {
            diagnostics.revisionMs += this.now() - started;
        }
    }

    private async load(
        input: Input,
        resource: CacheResource,
        key: string,
        diagnostics: EndpointDiagnostics
    ): Promise<EndpointExecution> {
        let before: CacheRevisions;
        try {
            before = await this.readRevisions(true, diagnostics);
        } catch {
            return this.bypass(input, diagnostics, "revision_unavailable");
        }
        this.synchronize(before);
        const response = await this.executeAction(input, diagnostics, true);
        if (response.status !== 200 || response.effects?.length) {
            this.telemetry.record(input.path, "rejected", "response");
            return response;
        }
        const start = this.now();
        let prepared: SerializedJsonResponse;
        try {
            const body = input.serialize(response.body);
            prepared = {
                kind: "serialized-json",
                body,
                etag: `W/"${createHash("sha256").update(body).digest("hex")}"`
            };
        } finally {
            diagnostics.buildMs += this.now() - start;
        }
        if (
            prepared.body.byteLength > (this.options.maxEntryBytes ?? 4 * MiB)
        ) {
            this.telemetry.record(input.path, "rejected", "entry_size");
            return prepared;
        }
        if (!this.admitting()) {
            this.telemetry.record(
                input.path,
                "rejected",
                "admission_suspended"
            );
            return prepared;
        }
        let after: CacheRevisions;
        try {
            after = await this.readRevisions(true, diagnostics);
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
        if (!this.admitting()) return prepared;
        const bytes =
            prepared.body.byteLength + Buffer.byteLength(key) * 2 + 512;
        const previous = this.entries.get(key);
        this.recordDecision(
            this.budget.grow(
                this.retained - (previous?.bytes ?? 0) + bytes,
                this.retained,
                this.now()
            )
        );
        if (bytes > this.budget.budget) {
            this.telemetry.record(input.path, "rejected", "budget");
            return prepared;
        }
        this.remove(key, "replaced");
        while (
            this.entries.size &&
            (this.retained + bytes > this.budget.budget ||
                this.entries.size >= (this.options.maxEntries ?? 2048))
        )
            this.evict("capacity");
        const entry = {
            response: prepared,
            resource,
            bytes,
            accessed: this.now()
        };
        this.entries.set(key, entry);
        this.initial.set(key, entry);
        this.retained += bytes;
        this.balance();
        this.telemetry.record(input.path, "admitted");
        return prepared;
    }

    private admitting() {
        return !this.disposed && this.budget.canAdmit(this.now());
    }

    private touch(key: string, entry: Entry) {
        entry.accessed = this.now();
        if (this.protected.delete(key)) this.protectedBytes -= entry.bytes;
        this.initial.delete(key);
        this.protected.set(key, entry);
        this.protectedBytes += entry.bytes;
        this.balance();
    }

    private balance() {
        while (
            this.protected.size &&
            this.protectedBytes > this.budget.budget * 0.8
        ) {
            const [key, entry] = this.protected.entries().next().value!;
            this.protected.delete(key);
            this.protectedBytes -= entry.bytes;
            this.initial.set(key, entry);
        }
    }

    private evict(reason: string) {
        this.balance();
        const key =
            this.initial.keys().next().value ??
            this.protected.keys().next().value;
        if (key !== undefined) this.remove(key, reason);
    }

    private synchronize(next: CacheRevisions) {
        if (this.revisions) {
            if (this.revisions.epoch !== next.epoch) this.clear("epoch");
            else
                for (const [key, entry] of this.entries)
                    if (
                        this.revisions.tokens[entry.resource] !==
                        next.tokens[entry.resource]
                    )
                        this.remove(key, "revision");
        }
        this.revisions = next;
    }

    private prune() {
        for (const [key, entry] of this.entries)
            if (this.now() - entry.accessed >= (this.options.idleMs ?? 600_000))
                this.remove(key, "idle");
        this.balance();
        while (this.retained > this.budget.budget && this.entries.size)
            this.evict("memory");
    }

    private remove(key: string, reason: string) {
        const entry = this.entries.get(key);
        if (!entry) return;
        this.retained -= entry.bytes;
        this.entries.delete(key);
        this.initial.delete(key);
        if (this.protected.delete(key)) this.protectedBytes -= entry.bytes;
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

    private recordDecision(decision: CacheMemoryDecision | undefined) {
        if (!decision) return;
        this.telemetry.decision(decision.reason);
        this.options.logger?.info(
            { event: "cache.memory.decision", ...decision },
            "Orçamento do cache atualizado"
        );
    }
}
