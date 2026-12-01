-- migration-safety: small table; "LoneWorkSession" holds working-alone sessions (a few a day per worker who works alone), and only rows that still hold a position the worker no longer shares change.
-- SEC-22: a position is kept only while the worker shares it. Remove the positions left on sessions
-- that have ended, or whose worker has turned sharing off, from before the server enforced this.
UPDATE "LoneWorkSession"
SET "latitude" = NULL, "longitude" = NULL, "locationAt" = NULL, "shareLocation" = false
WHERE ("status" = 'ENDED' OR "shareLocation" = false)
  AND ("latitude" IS NOT NULL OR "longitude" IS NOT NULL OR "locationAt" IS NOT NULL);
