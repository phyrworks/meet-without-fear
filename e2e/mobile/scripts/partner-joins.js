// single-user-journey.spec.ts step 19: Darryl joins through the API (the hermetic E2E auto-accept on his first
// session read). Nothing is sent on the join; A's draft now waits for A's review.
// Outputs: partnerId, partnerEmail, draftContentRe (the kept draft as an exact-match regex).
function assert(cond, what) {
  if (!cond) throw new Error('assertion failed: ' + what);
}
function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
var email = 'darryl-' + new Date().getTime() + '@e2e.test';
var seed = http.post(API_URL + '/api/e2e/seed', {
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: email, name: 'Darryl' }),
});
assert(seed.status === 201, 'seed Darryl, got ' + seed.status);
var partnerId = json(seed.body).id;
var state = http.get(API_URL + '/api/sessions/' + output.sessionId + '/state', {
  headers: { 'x-e2e-user-id': partnerId, 'x-e2e-user-email': email },
});
assert(state.status === 200, "Darryl's first session read is 200, got " + state.status);

var r = http.get(API_URL + '/api/sessions/' + output.sessionId + '/empathy/draft', {
  headers: { 'x-e2e-user-id': output.userId, 'x-e2e-user-email': output.userEmail },
});
var d = json(r.body).data;
assert(d.awaitingPartner === false, 'no longer awaiting the partner');
assert(d.alreadyConsented === false, 'nothing sent on the join');
assert(d.preJoinReview && d.preJoinReview.writtenAt === output.draftUpdatedAt, 'preJoinReview.writtenAt is the draft time');

output.partnerId = partnerId;
output.partnerEmail = email;
output.draftContentRe = escapeRegex(output.draftContent);
