// single-user-journey.spec.ts, "Edit first" step 23: the AI's proposal carries the revised text.
function assert(cond, what) {
  if (!cond) throw new Error('assertion failed: ' + what);
}
var headers = { 'x-e2e-user-id': output.userId, 'x-e2e-user-email': output.userEmail };
var d = json(http.get(API_URL + '/api/sessions/' + output.sessionId + '/empathy/draft', { headers: headers }).body).data;
assert(d.awaitingRevision === false, 'no longer awaiting revision');
assert(d.draft && d.draft.content.indexOf('worn out, and maybe scared') >= 0, 'the draft is the revision');
