-- An overtime call-out recorded by mistake is voided by a reversing entry that points at it.
-- A nullable column: existing rows keep NULL, and the running release ignores it. The unique index
-- (one reversal per entry) is built concurrently in the next migration.
ALTER TABLE "OvertimeEntry" ADD COLUMN "reversesId" UUID;
