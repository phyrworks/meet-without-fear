// single-user-journey.spec.ts, "send as is" end: the shared empathy statement is in A's messages.
// Outputs: statementId, statementRe (its content as an exact-match regex) for the chat-bubble assertion.
function assert(cond, what) {
  if (!cond) throw new Error('assertion failed: ' + what);
}
function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
var r = http.get(API_URL + '/api/sessions/' + output.sessionId + '/state', {
  headers: { 'x-e2e-user-id': output.userId, 'x-e2e-user-email': output.userEmail },
});
assert(r.status === 200, 'GET state is 200, got ' + r.status);
var d = json(r.body).data;
var statements = d.messages.messages.filter(function (m) {
  return m.role === 'EMPATHY_STATEMENT';
});
assert(statements.length > 0, 'an EMPATHY_STATEMENT message exists');
var last = statements[statements.length - 1];
var draft = json(
  http.get(API_URL + '/api/sessions/' + output.sessionId + '/empathy/draft', {
    headers: { 'x-e2e-user-id': output.userId, 'x-e2e-user-email': output.userEmail },
  }).body,
).data;
assert(draft.alreadyConsented === true, 'consent recorded once A sends');
output.statementId = last.id;
output.statementRe = escapeRegex(last.content);
