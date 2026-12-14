/**
 * M32 (review 2026-12-10, PAR-1): where the Inner Thoughts "Started a session with …" card goes. The backend keeps
 * no branching message, so the card is placed at the instant the reflection was linked (`linkedAt`).
 */
import { innerThoughtsBranchPoint } from '../innerThoughtsBranch';

const messages = [
  { timestamp: '2026-12-01T10:00:00.000Z' },
  { timestamp: '2026-12-01T10:05:00.000Z' },
  { timestamp: '2026-12-01T10:30:00.000Z' },
];

describe('innerThoughtsBranchPoint', () => {
  it('a session started from this reflection: the card sits at the link instant', () => {
    expect(
      innerThoughtsBranchPoint(
        { linkedPartnerSessionId: 'sess-1', linkedAt: '2026-12-01T10:06:00.000Z' },
        messages
      )
    ).toEqual({ partnerSessionId: 'sess-1', timestamp: '2026-12-01T10:06:00.000Z' });
  });

  it('no link, or no link instant: no card', () => {
    expect(innerThoughtsBranchPoint({ linkedPartnerSessionId: null, linkedAt: null }, messages)).toBeNull();
    expect(innerThoughtsBranchPoint({ linkedPartnerSessionId: 'sess-1', linkedAt: null }, messages)).toBeNull();
    expect(innerThoughtsBranchPoint(undefined, messages)).toBeNull();
  });

  it('a reflection opened from a partner session (linked before its first message) is not a branch: no card', () => {
    expect(
      innerThoughtsBranchPoint(
        { linkedPartnerSessionId: 'sess-1', linkedAt: '2026-12-01T09:59:59.000Z' },
        messages
      )
    ).toBeNull();
    expect(
      innerThoughtsBranchPoint({ linkedPartnerSessionId: 'sess-1', linkedAt: '2026-12-01T09:59:59.000Z' }, [])
    ).toBeNull();
  });
});
