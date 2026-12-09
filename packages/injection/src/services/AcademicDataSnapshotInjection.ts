import {
    loadAcademicPartition,
    reconcileAcademicPartition,
    type AcademicReconciliationOptions
} from "./AcademicReconciliation.js";
import type { InjectionContext } from "./InjectionTypes.js";

export async function injectAcademicDataSnapshot(
    context: InjectionContext,
    options: AcademicReconciliationOptions = {}
) {
    const { manifest, data } = await loadAcademicPartition(context);
    await reconcileAcademicPartition(context, manifest, data, options);
}
