-- Historical 'sent' reminders stay archived and do not restart.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS next_followup_at TIMESTAMPTZ;
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE reminders DROP CONSTRAINT IF EXISTS reminders_status_chk;
ALTER TABLE reminders ADD CONSTRAINT reminders_status_chk
    CHECK (status IN ('pending', 'sent', 'completed', 'cancelled', 'failed'));
CREATE INDEX IF NOT EXISTS reminders_pending_followup_idx
    ON reminders (next_followup_at)
    WHERE status = 'pending' AND next_followup_at IS NOT NULL;
COMMIT;
