/**
 * Open Due Tending Entries
 *
 * CLI entrypoint for scheduled check-ins (TS-11: on `follow_up`). Runs as the
 * WORKER: every writer uses the worker connection (WORKER_DATABASE_URL = mwf_worker; work-k5fk.10.5) and
 * finds its work by the partial indexes — sql_follow_up_due (SCHEDULED by
 * scheduled_for) and sql_reminder_due (SCHEDULED reminders by remind_at). It also closes
 * the shared check-ins whose response window has passed (expireTimedOutTendingCycles:
 * OPEN | PARTIAL past response_deadline_at → EXPIRED; work-k5fk.38), and the NEW_PROCESS follow-up sessions whose
 * invitation expired unanswered (abandonExpiredFollowUps → ABANDONED; work-k5fk.38 H8).
 * Invoke via:
 *   npx tsx src/scripts/open-due-tending-entries.ts
 */

import {
  abandonExpiredFollowUps,
  expireTimedOutTendingCycles,
  openDueTendingEntries,
  processDueTendingReminders,
} from '../services/tending.service';

async function main(): Promise<void> {
  const [entries, reminders, timedOut, expiredFollowUps] = await Promise.all([
    openDueTendingEntries(),
    processDueTendingReminders(),
    expireTimedOutTendingCycles(),
    abandonExpiredFollowUps(),
  ]);
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ ok: true, entries, reminders, timedOut, expiredFollowUps }, null, 2));
}

main()
  .catch(err => {
    // eslint-disable-next-line no-console
    console.error('[open-due-tending-entries] failed:', err);
    process.exit(1);
  })
  .finally(() => {
    process.exit(0);
  });
