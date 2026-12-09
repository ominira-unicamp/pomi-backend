import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const MiB = 1024 * 1024;
export type CacheMemory = {
    available: number;
    some: number;
    full: number;
};

export function parseCacheMemory(
    meminfo: string,
    pressure: string
): CacheMemory {
    const available = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo);
    const some = /^some avg10=([\d.]+)/m.exec(pressure);
    const full = /^full avg10=([\d.]+)/m.exec(pressure);
    if (!available || !some || !full)
        throw new Error("Memory indicators unavailable");
    return {
        available: Number(available[1]) * 1024,
        some: Number(some[1]),
        full: Number(full[1])
    };
}

export async function readCacheMemory(
    read: (path: string) => Promise<string> = (path) => readFile(path, "utf8")
): Promise<CacheMemory> {
    const [meminfo, pressure, cgroups] = await Promise.all([
        read("/proc/meminfo"),
        read("/proc/pressure/memory"),
        read("/proc/self/cgroup")
    ]);
    const memory = parseCacheMemory(meminfo, pressure);
    const v2 = /^0::(.*)$/m.exec(cgroups);
    const v1 = /^\d+:[^\n]*\bmemory\b[^\n]*:(.*)$/m.exec(cgroups);
    if (!v2 && !v1) throw new Error("Memory cgroup unavailable");
    const root = v2 ? "/sys/fs/cgroup" : "/sys/fs/cgroup/memory";
    const relative = (v2 ?? v1)![1];
    const directories = [
        ...new Set([root, resolve(root, `.${relative}`)])
    ].filter(
        (directory) => directory === root || directory.startsWith(`${root}/`)
    );
    let found = false;
    for (let directory of directories) {
        while (directory.startsWith(root)) {
            try {
                const [limit, used] = await Promise.all([
                    read(
                        join(
                            directory,
                            v2 ? "memory.max" : "memory.limit_in_bytes"
                        )
                    ),
                    read(
                        join(
                            directory,
                            v2 ? "memory.current" : "memory.usage_in_bytes"
                        )
                    )
                ]);
                found = true;
                if (limit.trim() !== "max") {
                    const remaining =
                        Number(limit.trim()) - Number(used.trim());
                    if (!Number.isFinite(remaining))
                        throw new Error("Invalid memory cgroup");
                    memory.available = Math.min(
                        memory.available,
                        Math.max(0, remaining)
                    );
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                    throw error;
            }
            if (directory === root) break;
            directory = resolve(directory, "..");
        }
    }
    if (!found) throw new Error("Memory cgroup indicators unavailable");
    return memory;
}

export type CacheMemoryMode =
    | "starting"
    | "healthy"
    | "constrained"
    | "pressure"
    | "recovering"
    | "unavailable";
export type CacheMemoryDecision = {
    reason: string;
    previousBudget: number;
    budget: number;
    previousMode: CacheMemoryMode;
    mode: CacheMemoryMode;
    admitting: boolean;
    retained: number;
    available: number | null;
    some: number | null;
    full: number | null;
    sampleAgeMs: number | null;
    errorCode?: string;
};

export class CacheMemoryBudget {
    budget: number;
    admitting = false;
    mode: CacheMemoryMode = "starting";
    private sample:
        | { memory: CacheMemory; retained: number; at: number }
        | undefined;
    private failed = false;
    private paused = false;
    private pressureSamples = 0;
    private healthySince: number | undefined;
    private healthySamples = 0;
    private lastPressureCut = -Infinity;
    private reason = "starting";

    constructor(
        readonly maximum: number,
        initial = 192 * MiB
    ) {
        this.budget = Math.min(initial, maximum);
    }

    memoryState(now: number) {
        return this.sample
            ? {
                  ...this.sample.memory,
                  ageMs: now - this.sample.at,
                  probeSucceeded: !this.failed
              }
            : undefined;
    }

    canAdmit(now: number) {
        return (
            this.admitting && !!this.sample && now - this.sample.at <= 30_000
        );
    }

    evaluate(
        memory: CacheMemory | undefined,
        retained: number,
        now: number,
        errorCode?: string
    ): CacheMemoryDecision | undefined {
        const before = this.previous();
        this.failed = !memory;
        if (!memory) {
            this.resetHealthy();
            this.pressureSamples = 0;
            const fresh = !!this.sample && now - this.sample.at <= 30_000;
            this.mode = fresh ? "constrained" : "unavailable";
            this.admitting = fresh && !this.paused;
            return this.decision(
                before,
                fresh ? "probe_failed_grace" : "probe_unavailable",
                retained,
                now,
                errorCode
            );
        }
        this.sample = { memory, retained, at: now };
        if (memory.available < 128 * MiB) {
            this.budget = 0;
            this.pause();
            this.mode = "pressure";
            this.pressureSamples = 0;
            return this.decision(before, "emergency_available", retained, now);
        }
        if (memory.available < 256 * MiB) {
            this.budget = Math.min(
                this.budget,
                Math.max(0, retained + memory.available - 256 * MiB)
            );
            this.pause();
            this.mode = "pressure";
            this.pressureSamples = 0;
            return this.decision(before, "critical_available", retained, now);
        }
        this.budget = Math.min(
            this.budget,
            retained + memory.available - 256 * MiB
        );
        if (memory.some >= 5 || memory.full >= 1) {
            this.resetHealthy();
            this.pressureSamples++;
            if (
                this.pressureSamples >= 3 &&
                now - this.lastPressureCut >= 30_000
            ) {
                this.budget = Math.floor(this.budget * 0.75);
                this.lastPressureCut = now;
                this.pause();
                this.mode = "pressure";
                return this.decision(before, "sustained_psi", retained, now);
            }
            this.mode = this.paused ? "pressure" : "constrained";
            this.admitting = !this.paused;
            return this.decision(
                before,
                this.paused ? "psi_cooldown" : "transient_psi",
                retained,
                now
            );
        }
        this.pressureSamples = 0;
        if (memory.available < 384 * MiB) {
            this.resetHealthy();
            this.mode = this.paused ? "recovering" : "constrained";
            this.admitting = !this.paused;
            return this.decision(before, "limited_headroom", retained, now);
        }
        if (this.paused) {
            this.healthySince ??= now;
            this.healthySamples++;
            if (now - this.healthySince >= 10_000 && this.healthySamples >= 2)
                this.paused = false;
        }
        this.mode = this.paused ? "recovering" : "healthy";
        this.admitting = !this.paused;
        return this.decision(
            before,
            this.paused ? "recovery_wait" : "healthy",
            retained,
            now
        );
    }

    grow(
        required: number,
        retained: number,
        now: number
    ): CacheMemoryDecision | undefined {
        if (
            required <= this.budget ||
            !this.canAdmit(now) ||
            this.failed ||
            this.mode !== "healthy" ||
            !this.sample ||
            now - this.sample.at > 10_000
        )
            return;
        const before = this.previous();
        const headroomLimit =
            this.sample.retained +
            Math.max(0, this.sample.memory.available - 384 * MiB);
        const target = Math.min(
            this.maximum,
            headroomLimit,
            Math.max(
                this.budget + 32 * MiB,
                Math.ceil(required / (32 * MiB)) * 32 * MiB
            )
        );
        if (target <= this.budget) return;
        this.budget = target;
        return this.decision(before, "demand_growth", retained, now);
    }

    private pause() {
        this.paused = true;
        this.admitting = false;
        this.resetHealthy();
    }

    private resetHealthy() {
        this.healthySince = undefined;
        this.healthySamples = 0;
    }

    private previous() {
        return {
            budget: this.budget,
            mode: this.mode,
            admitting: this.admitting,
            reason: this.reason
        };
    }

    private decision(
        before: ReturnType<CacheMemoryBudget["previous"]>,
        reason: string,
        retained: number,
        now: number,
        errorCode?: string
    ): CacheMemoryDecision | undefined {
        this.reason = reason;
        if (
            before.budget === this.budget &&
            before.mode === this.mode &&
            before.admitting === this.admitting &&
            before.reason === reason
        )
            return;
        return {
            reason,
            previousBudget: before.budget,
            budget: this.budget,
            previousMode: before.mode,
            mode: this.mode,
            admitting: this.admitting,
            retained,
            available: this.sample?.memory.available ?? null,
            some: this.sample?.memory.some ?? null,
            full: this.sample?.memory.full ?? null,
            sampleAgeMs: this.sample ? now - this.sample.at : null,
            ...(errorCode ? { errorCode } : {})
        };
    }
}
