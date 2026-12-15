// single-user-journey.spec.ts, "Edit first": the server's state after A chose Edit first, and again after the
// next open. Env: STEP = after-edit | after-reopen.
// The web spec also checks the edit-first POST answered 202 exactly once (editFirstPosts) and that the opener is on
// the page exactly once; a native run cannot watch requests or count matches on screen, so this asserts the
// server's results: the review ended, the draft is unchanged and awaiting revision, nothing was consented, and A's
// conversation holds exactly one opener (the device shows it: asserted by the flow).
function assert(cond, what) {
  if (!cond) throw new Error('assertion failed (' + STEP + '): ' + what);
}
var headers = { 'x-e2e-user-id': output.userId, 'x-e2e-user-email': output.userEmail };
var d = json(http.get(API_URL + '/api/sessions/' + output.sessionId + '/empathy/draft', { headers: headers }).body).data;
assert(d.preJoinReview === null, 'the review is over');
assert(d.alreadyConsented === false, 'nothing consented');
assert(d.draft && d.draft.content === output.draftContent, 'the draft is kept as written');
assert(d.draft.readyToShare === false, 'the draft is not ready (A is editing)');
assert(d.awaitingRevision === true, 'awaiting revision');

var opener = /^Here's what you wrote (earlier today|yesterday), before your partner joined\. Nothing has been sent\. Reading it now, what feels different\?$/;
var state = json(http.get(API_URL + '/api/sessions/' + output.sessionId + '/state', { headers: headers }).body).data;
var openers = state.messages.messages.filter(function (m) {
  return typeof m.content === 'string' && opener.test(m.content);
});
assert(openers.length === 1, 'exactly one opener in the conversation, got ' + openers.length);
