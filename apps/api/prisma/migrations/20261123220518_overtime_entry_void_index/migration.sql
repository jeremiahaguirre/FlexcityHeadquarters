-- One reversal per overtime entry, even if two people void it at once. CONCURRENTLY, so call-outs
-- keep being recorded while it builds. It must be the only statement in its migration: it cannot run
-- inside a transaction.
-- No IF NOT EXISTS: a failed concurrent build leaves an INVALID index behind, and a retry must
-- fail loudly rather than keep it. Recovery: DROP INDEX CONCURRENTLY IF EXISTS "OvertimeEntry_reversesId_key";
-- then npx prisma migrate resolve --rolled-back 20261123220518_overtime_entry_void_index, and deploy.
CREATE UNIQUE INDEX CONCURRENTLY "OvertimeEntry_reversesId_key" ON "OvertimeEntry"("reversesId");
