/**
 * work-k5fk.41 (k5fk.38 K3): the lock order of a deciding check-in's session effects. Every path takes the source
 * session's advisory lock (startLinkedProcessTx's) before any lock on its session row (app.session_set_status), so a
 * FULL_CLOSURE + NEW_PROCESS request and a NEW_PROCESS-only one cannot deadlock (one holding the row and waiting for the
 * advisory lock, the other the reverse). Unit-level: the statements, in order, against a recording transaction.
 */

jest.mock('../../lib/prisma', () => ({ prisma: {}, getWorkerPrisma: () => ({}), getAiPrisma: () => ({}) }));

import { applyDecidedSessionEffectsTx } from '../tending.service';

type Recorded = string;

function recordingTx(): { tx: unknown; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const sql = (strings: TemplateStringsArray) => strings.join('?').replace(/\s+/g, ' ').trim();
  const tx = {
    $executeRaw: async (strings: TemplateStringsArray) => {
      calls.push(sql(strings));
      return 1;
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      calls.push(sql(strings));
      throw new Error('stop'); // past the locks; the rest is not under test
    },
  };
  return { tx, calls };
}

const viewer = {
  sessionId: 's-1',
  userId: 'u-1',
  sessionStatus: 'ACTIVE',
  members: ['u-1', 'u-2'],
  humans: ['u-1', 'u-2'],
};
const firstIndex = (calls: Recorded[], needle: string) => calls.findIndex(c => c.includes(needle));

describe('applyDecidedSessionEffectsTx lock order (K3, work-k5fk.41)', () => {
  it('FULL_CLOSURE with NEW_PROCESS: the advisory lock comes before the session row lock', async () => {
    const { tx, calls } = recordingTx();
    await expect(
      applyDecidedSessionEffectsTx(
        tx as never,
        viewer as never,
        [{ outcome: 'FULL_CLOSURE' }, { outcome: 'NEW_PROCESS' }],
        false,
        new Date(),
      ),
    ).rejects.toThrow('stop');
    const advisory = firstIndex(calls, 'pg_advisory_xact_lock');
    const row = firstIndex(calls, 'app.session_set_status');
    expect(advisory).toBe(0);
    expect(row).toBeGreaterThan(advisory);
  });

  it('FULL_CLOSURE alone takes the same advisory lock first', async () => {
    const { tx, calls } = recordingTx();
    await applyDecidedSessionEffectsTx(tx as never, viewer as never, [{ outcome: 'FULL_CLOSURE' }], false, new Date());
    expect(firstIndex(calls, 'pg_advisory_xact_lock')).toBe(0);
    expect(firstIndex(calls, 'app.session_set_status')).toBe(1);
  });

  it('nothing decided: no lock at all', async () => {
    const { tx, calls } = recordingTx();
    await applyDecidedSessionEffectsTx(tx as never, viewer as never, [], false, new Date());
    expect(calls).toEqual([]);
  });
});
