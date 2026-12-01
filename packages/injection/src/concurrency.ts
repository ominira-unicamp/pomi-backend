export async function mapWithConcurrency<T, R>(
    values: T[],
    concurrency: number,
    operation: (value: T) => Promise<R>
) {
    const results: R[] = new Array(values.length);
    let next = 0;
    let failed = false;
    let failure: unknown;
    await Promise.all(
        Array.from(
            { length: Math.min(concurrency, values.length) },
            async () => {
                while (!failed && next < values.length) {
                    const index = next++;
                    try {
                        results[index] = await operation(values[index]);
                    } catch (error) {
                        failed = true;
                        failure = error;
                    }
                }
            }
        )
    );
    if (failed) throw failure;
    return results;
}
