// Maestro runScript (runs in the Maestro CLI on the host, not on the device).
// Seeds a fresh E2E user and creates their session, as single-user-journey.spec.ts does through Playwright's
// request context. Env: API_URL (run-flows.ts passes -e API_URL=...), FIXTURE (optional mocked-AI fixture id,
// sent as x-e2e-fixture-id like the web suite's header), USER_NAME (optional), INVITE_NAME (optional).
// Outputs: userId, userEmail, sessionId, invitationId, fixture.

var fixture = typeof FIXTURE !== 'undefined' && FIXTURE ? FIXTURE : 'user-a-full-journey';
var userName = typeof USER_NAME !== 'undefined' && USER_NAME ? USER_NAME : 'Shantam';
var inviteName = typeof INVITE_NAME !== 'undefined' && INVITE_NAME ? INVITE_NAME : 'Darryl';
var email = 'native-' + new Date().getTime() + '@e2e.test';

var seed = http.post(API_URL + '/api/e2e/seed', {
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: email, name: userName }),
});
if (seed.status !== 201) throw new Error('POST /api/e2e/seed failed: ' + seed.status);
var userId = json(seed.body).id;

var created = http.post(API_URL + '/api/sessions', {
  headers: {
    'Content-Type': 'application/json',
    'x-e2e-user-id': userId,
    'x-e2e-user-email': email,
    'x-e2e-fixture-id': fixture,
  },
  body: JSON.stringify({ inviteName: inviteName }),
});
if (created.status < 200 || created.status >= 300) throw new Error('POST /api/sessions failed: ' + created.status);

output.userId = userId;
output.userEmail = email;
var createdData = json(created.body).data;
output.sessionId = createdData.session.id;
output.invitationId = createdData.invitationId;
output.fixture = fixture;
