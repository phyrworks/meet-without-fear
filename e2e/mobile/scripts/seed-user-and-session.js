// Maestro runScript (runs in the Maestro CLI on the host, not on the device).
// Seeds a fresh E2E user and creates their session, as single-user-journey.spec.ts does
// through Playwright's request context. Outputs: userId, userEmail, sessionId.
// API_URL comes from the flow's env (run-flows.ts passes -e API_URL=...).

var email = 'native-' + new Date().getTime() + '@e2e.test';

var seed = http.post(API_URL + '/api/e2e/seed', {
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: email, name: 'Shantam' }),
});
if (seed.status !== 201) throw new Error('POST /api/e2e/seed failed: ' + seed.status);
var userId = json(seed.body).id;

var created = http.post(API_URL + '/api/sessions', {
  headers: {
    'Content-Type': 'application/json',
    'x-e2e-user-id': userId,
    'x-e2e-user-email': email,
  },
  body: JSON.stringify({ inviteName: 'Darryl' }),
});
if (created.status < 200 || created.status >= 300) throw new Error('POST /api/sessions failed: ' + created.status);

output.userId = userId;
output.userEmail = email;
output.sessionId = json(created.body).data.session.id;
