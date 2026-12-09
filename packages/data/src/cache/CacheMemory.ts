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

export class CacheMemoryBudget {
    budget: number;
    admitting = false;
    private healthySince: number | undefined;
    private lastGrowth = 0;
    private recovering = false;

    constructor(
        readonly maximum: number,
        initial = 64 * MiB
    ) {
        this.budget = Math.min(initial, maximum);
    }

    evaluate(
        memory: CacheMemory | undefined,
        retained: number,
        demand: boolean,
        now: number
    ) {
        if (!memory) {
            this.admitting = false;
            this.healthySince = undefined;
            this.recovering = true;
            return;
        }
        if (memory.available < 256 * MiB) {
            this.budget = 0;
            this.admitting = false;
            this.healthySince = undefined;
            this.recovering = true;
            return;
        }
        if (
            memory.some >= 1 ||
            memory.full >= 0.1 ||
            memory.available < 512 * MiB
        ) {
            this.budget = Math.max(
                0,
                Math.min(
                    Math.floor(this.budget / 2),
                    retained + memory.available - 512 * MiB
                )
            );
            this.admitting = false;
            this.healthySince = undefined;
            this.recovering = true;
            return;
        }
        this.budget = Math.min(
            this.budget,
            retained + memory.available - 512 * MiB
        );
        this.healthySince ??= now;
        if (this.recovering && now - this.healthySince < 60_000) return;
        this.admitting = true;
        this.recovering = false;
        if (
            demand &&
            now - this.healthySince >= 60_000 &&
            now - this.lastGrowth >= 5_000
        ) {
            const growth = Math.min(16 * MiB, this.maximum - this.budget);
            if (memory.available - growth >= 512 * MiB) {
                this.budget += growth;
                this.lastGrowth = now;
            }
        }
    }
}
