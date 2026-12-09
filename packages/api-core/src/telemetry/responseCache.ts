import { metrics } from "@opentelemetry/api";

export type ResponseCacheState = {
    bytes: number;
    budget: number;
    entries: number;
    pending: number;
    rss: number;
    admitting: boolean;
};
export function createResponseCacheMetrics(state: () => ResponseCacheState) {
    const meter = metrics.getMeter("pomi-response-cache");
    const events = meter.createCounter("pomi_response_cache_events_total");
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
        observer.observe(bytes, value.bytes);
        observer.observe(budget, value.budget);
        observer.observe(entries, value.entries);
        observer.observe(pending, value.pending);
        observer.observe(rss, value.rss);
        observer.observe(admitting, Number(value.admitting));
    };
    const instruments = [bytes, budget, entries, pending, rss, admitting];
    meter.addBatchObservableCallback(callback, instruments);
    return {
        record(route: string, outcome: string, reason = "none") {
            events.add(1, { route, outcome, reason });
        },
        dispose() {
            meter.removeBatchObservableCallback(callback, instruments);
        }
    };
}
