// single-user-journey.spec.ts step 18: before the partner joins, the draft is kept on the server and nothing was
// sent. The web spec also counts the page's draft-write responses (none >= 400, at least one) and consent POSTs
// (none); a native run cannot watch the app's requests, so this asserts their results on the server instead:
// a draft exists, and no consent was recorded (alreadyConsented false).
function e2eHeaders() {
  return { 'x-e2e-user-id': output.userId, 'x-e2e-user-email': output.userEmail };
}
function assert(cond, what) {
  if (!cond) throw new Error('assertion failed: ' + what);
}
var r = http.get(API_URL + '/api/sessions/' + output.sessionId + '/empathy/draft', { headers: e2eHeaders() });
assert(r.status === 200, 'GET empathy/draft is 200, got ' + r.status);
var d = json(r.body).data;
assert(d.awaitingPartner === true, 'awaitingPartner');
assert(d.canConsent === false, 'canConsent is false');
assert(d.preJoinReview === null, 'no preJoinReview yet');
assert(d.alreadyConsented !== true, 'no consent before the join');
assert(d.draft && d.draft.content, 'the draft is kept');
output.draftContent = d.draft.content;
output.draftUpdatedAt = d.draft.updatedAt;
