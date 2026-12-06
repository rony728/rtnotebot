BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS monthly_day SMALLINT;
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS monthly_series_id UUID;
ALTER TABLE reminders DROP CONSTRAINT IF EXISTS reminders_monthly_chk;
ALTER TABLE reminders ADD CONSTRAINT reminders_monthly_chk CHECK (
    (monthly_day IS NULL AND monthly_series_id IS NULL) OR
    (monthly_day IS NOT NULL AND monthly_day BETWEEN 1 AND 31 AND monthly_series_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS reminders_one_pending_monthly_idx
    ON reminders (monthly_series_id)
    WHERE status = 'pending' AND monthly_series_id IS NOT NULL;

COMMIT;
