export function academicUnitRepairPlan(units) {
    const canonical = new Map(
        units
            .filter((unit) => /^[A-Z][A-Z0-9]{1,9}$/.test(unit.code))
            .map((unit) => [unit.code, unit])
    );
    return units
        .filter((unit) => !canonical.has(unit.code))
        .map((unit) => {
            const target = canonical.get(unit.name);
            const match = unit.code.match(/^[A-Z][A-Z0-9]* (.+)$/);
            if (!target || match?.[1] !== target.name)
                throw new Error(
                    `Unidade sem correspondência inequívoca: ${unit.id}`
                );
            return {
                from: unit.id,
                to: target.id,
                code: unit.code,
                canonicalCode: target.code
            };
        });
}
