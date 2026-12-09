import { metrics } from "@opentelemetry/api";

export type ResponseCacheState = {
    bytes: number;
    budget: number;
    entries: number;
    pending: number;
    rss: number;
    admitting: boolean;
    memory?: {
        available: number;
        some: number;
        full: number;
        ageMs: number;
        probeSucceeded: boolean;
    };
    queues?: Array<{
        resource: string;
        segment: string;
        bytes: number;
        entries: number;
    }>;
};
export function createResponseCacheMetrics(state: () => ResponseCacheState) {
    const meter = metrics.getMeter("pomi-response-cache");
    const events = meter.createCounter("pomi_response_cache_events_total");
    const decisions = meter.createCounter(
        "pomi_response_cache_memory_decisions_total"
    );
    const available = meter.createObservableGauge(
        "pomi_response_cache_available_bytes",
        { unit: "By" }
    );
    const some = meter.createObservableGauge("pomi_response_cache_psi_some", {
        unit: "%"
    });
    const full = meter.createObservableGauge("pomi_response_cache_psi_full", {
        unit: "%"
    });
    const age = meter.createObservableGauge(
        "pomi_response_cache_memory_sample_age_ms",
        { unit: "ms" }
    );
    const probe = meter.createObservableGauge(
        "pomi_response_cache_memory_probe_success"
    );
    const queueBytes = meter.createObservableGauge(
        "pomi_response_cache_queue_bytes",
        { unit: "By" }
    );
    const queueEntries = meter.createObservableGauge(
        "pomi_response_cache_queue_entries"
    );
    const bytes = meter.createObservableGauge("pomi_response_cache_bytes", {
        unit: "By"
    });
    const budget = meter.createObservableGauge(
        "pomi_response_cache_budget_bytes",
        { unit: "By" }
    );
    const entries = meter.createObservableGauge("pomi_response_cache_entries");
    const pending = meter.createObservableGauge("pomi_response_cache_pending");
    const rss = meter.createObservableGauge("pomi_response_cache_rss_bytes", {
        unit: "By"
    });
    const admitting = meter.createObservableGauge(
        "pomi_response_cache_admitting"
    );
    const callback: Parameters<typeof meter.addBatchObservableCallback>[0] = (
        observer
    ) => {
        const value = state();
        if (value.memory) {
            observer.observe(available, value.memory.available);
            observer.observe(some, value.memory.some);
            observer.observe(full, value.memory.full);
            observer.observe(age, value.memory.ageMs);
        }
        observer.observe(probe, Number(value.memory?.probeSucceeded ?? false));
        for (const queue of value.queues ?? []) {
            const attributes = {
                resource: queue.resource,
                segment: queue.segment
            };
            observer.observe(queueBytes, queue.bytes, attributes);
            observer.observe(queueEntries, queue.entries, attributes);
        }
        observer.observe(bytes, value.bytes);
        observer.observe(budget, value.budget);
        observer.observe(entries, value.entries);
        observer.observe(pending, value.pending);
        observer.observe(rss, value.rss);
        observer.observe(admitting, Number(value.admitting));
    };
    const instruments = [
        bytes,
        budget,
        entries,
        pending,
        rss,
        admitting,
        available,
        some,
        full,
        age,
        probe,
        queueBytes,
        queueEntries
    ];
    meter.addBatchObservableCallback(callback, instruments);
    return {
        record(route: string, outcome: string, reason = "none") {
            events.add(1, { route, outcome, reason });
        },
        decision(reason: string) {
            decisions.add(1, { reason });
        },
        dispose() {
            meter.removeBatchObservableCallback(callback, instruments);
        }
    };
}
