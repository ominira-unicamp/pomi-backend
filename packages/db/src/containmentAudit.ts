import type { PrismaClient } from "../prisma/generated/client.js";

const tables = [
    "CourseContainment",
    "CourseContainmentGroup",
    "CourseContainmentMember"
] as const;

export async function installContainmentAudit(prisma: PrismaClient) {
    await prisma.$transaction(async (transaction) => {
        const [state] = await transaction.$queryRaw<
            Array<{ present: boolean }>
        >`
            SELECT to_regprocedure('data."captureDataAuditEvent"()') IS NOT NULL AS present
        `;
        if (!state?.present)
            throw new Error("Função de auditoria institucional ausente");
        for (const table of tables) {
            const [relation] = await transaction.$queryRaw<
                Array<{ present: boolean; installed: boolean }>
            >`
                SELECT to_regclass(${`data."${table}"`}) IS NOT NULL AS present,
                    EXISTS (
                        SELECT 1 FROM pg_trigger
                        WHERE tgrelid = to_regclass(${`data."${table}"`})
                            AND tgname = 'captureDataAuditEvent' AND NOT tgisinternal
                    ) AS installed
            `;
            if (!relation?.present)
                throw new Error(`Tabela de continência ausente: ${table}`);
            if (!relation.installed)
                await transaction.$executeRawUnsafe(
                    `CREATE TRIGGER "captureDataAuditEvent" AFTER INSERT OR UPDATE OR DELETE ON data."${table}" FOR EACH ROW EXECUTE FUNCTION data."captureDataAuditEvent"()`
                );
        }
    });
}
