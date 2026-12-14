import { redactInvitationRefs, redactInvitationRefsDeep } from '../redact-invitation';

/**
 * AR1-10 (review 2026-12-10): until it is claimed, an invitation's id is its bearer secret (M20). Sentry records it
 * from request URLs, span attributes, network and console breadcrumbs; these redact it there.
 */
const ID = '01938c5e-7f2a-7b3c-9d4e-5f6a7b8c9d0e';

describe('redactInvitationRefs', () => {
  it.each([
    [`GET /api/v1/invitations/${ID}`, 'GET /api/v1/invitations/:id'],
    [
      `https://api.example.com/api/v1/invitations/${ID}/accept?x=1`,
      'https://api.example.com/api/v1/invitations/:id/accept?x=1',
    ],
    [`https://meetwithoutfear.com/invitation/${ID}`, 'https://meetwithoutfear.com/invitation/:id'],
    [`meetwithoutfear://invitation/${ID}`, 'meetwithoutfear://invitation/:id'],
    [`[Invitation] Received invitation: ${ID}`, '[Invitation] Received invitation: :id'],
    [`Invitation ${ID.toUpperCase()} not found`, 'Invitation :id not found'],
  ])('%s', (text, expected) => {
    expect(redactInvitationRefs(text)).toBe(expected);
  });

  it('leaves ids alone in text that does not mention an invitation', () => {
    expect(redactInvitationRefs(`GET /api/v1/sessions/${ID}/state`)).toBe(`GET /api/v1/sessions/${ID}/state`);
  });
});

describe('redactInvitationRefsDeep', () => {
  it('redacts every string in an event-shaped object, in place, and survives cycles', () => {
    const event: Record<string, unknown> = {
      transaction: `GET /api/v1/invitations/${ID}`,
      breadcrumbs: [{ category: 'xhr', data: { url: `https://api/v1/invitations/${ID}`, status_code: 200 } }],
      spans: [
        {
          description: `GET https://api/v1/invitations/${ID}`,
          data: { 'url.full': `https://api/v1/invitations/${ID}` },
        },
      ],
      count: 3,
    };
    event.self = event;
    expect(redactInvitationRefsDeep(event)).toBe(event);
    expect(JSON.stringify({ ...event, self: undefined })).not.toContain(ID);
    expect(event.count).toBe(3);
  });
});
