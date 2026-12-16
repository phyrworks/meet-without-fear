// single-user-journey.spec.ts, "Edit first" end: exactly one statement was shared, and it is the revision.
// (The web spec also counts one consent POST; here: consent recorded, one EMPATHY_STATEMENT.)
function assert(cond, what) {
  if (!cond) throw new Error('assertion failed: ' + what);
}
var headers = { 'x-e2e-user-id': output.userId, 'x-e2e-user-email': output.userEmail };
var state = json(http.get(API_URL + '/api/sessions/' + output.sessionId + '/state', { headers: headers }).body).data;
var statements = state.messages.messages.filter(function (m) {
  return m.role === 'EMPATHY_STATEMENT';
});
assert(statements.length === 1, 'one shared statement, got ' + statements.length);
assert(statements[0].content.indexOf('worn out, and maybe scared') >= 0, 'the shared statement is the revision');
var d = json(http.get(API_URL + '/api/sessions/' + output.sessionId + '/empathy/draft', { headers: headers }).body).data;
assert(d.alreadyConsented === true, 'consent recorded');
