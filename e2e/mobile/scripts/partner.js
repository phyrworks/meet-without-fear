// two-browser-full-flow.spec.ts, the partner's side: Darryl (B) is driven through the API while the device is
// Shantam (A). Env: STEP (below), API_URL. Reads output.sessionId, invitationId, userId, userEmail.
//
// Privacy: besides what the device shows, each step before a share checks that A's own API reads do not carry
// B's unshared content (A's /messages, /state, /empathy/partner, /needs/comparison, /stage4).
//
// Steps:
//   join      seed B, accept the invitation, sign the compact.         Outputs partnerId, partnerEmail.
//   witness   B's four Stage 1 messages; the last offers feel-heard; B confirms.
//   draft     B's three Stage 2 messages; the last brings B's empathy draft (kept, not shared).
//                                                                      Outputs partnerDraftRe.
//   share     B marks the draft ready and shares it (the second share: the reconciler runs).
//   validate  both validate the other's empathy (the web spec does both through the API), Stage 3 begins.
//   needs     both have a needs summary (extracted, else seeded as the web spec does); B's are not A's to see.
//                                                                      Outputs partnerNeedRe.
//   a-shared-needs  A's share (sent on the device) is recorded; B's needs are still not A's to see.
//   b-shares-needs  B shares; both lists are revealed and Stage 4 begins for both.
//   stage4    proposals, private until shared; stances hidden until both share; close; Tending.
//                                                                      Outputs partnerProposalRe.
var PARTNER_FIXTURE = 'reconciler-no-gaps';
var A_FIXTURE = 'user-a-full-journey';

var B_STAGE1 = [
  'Things have been tense lately',
  "I feel like we've just been miscommunicating",
  "I want them to know I still care, even when I'm stressed",
  'Exactly. I just want us to be on the same page again',
];
var B_STAGE2 = [
  'Yes, I feel understood',
  'I think they might be feeling frustrated too',
  'Maybe they feel like I pull away when stressed and they want to connect',
];
var B_NEEDS = [
  { need: 'I need understanding about how exhausted I am after work', category: 'CONNECTION' },
  { need: 'I need emotional support when I come home tired', category: 'SAFETY' },
];
var A_NEEDS = [
  { need: 'I need to feel appreciated for the work I do around the house', category: 'RECOGNITION' },
  { need: 'I need us to share responsibilities more equally', category: 'FAIRNESS' },
];

function assert(cond, what) {
  if (!cond) throw new Error('assertion failed: ' + what);
}
function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function pause(ms) {
  var until = new Date().getTime() + ms;
  while (new Date().getTime() < until) {
    // Maestro scripts have no timers.
  }
}
function headersFor(who) {
  var h = { 'Content-Type': 'application/json' };
  if (who === 'B') {
    h['x-e2e-user-id'] = output.partnerId;
    h['x-e2e-user-email'] = output.partnerEmail;
    h['x-e2e-fixture-id'] = PARTNER_FIXTURE;
  } else {
    h['x-e2e-user-id'] = output.userId;
    h['x-e2e-user-email'] = output.userEmail;
    h['x-e2e-fixture-id'] = A_FIXTURE;
  }
  return h;
}
var base = API_URL + '/api/sessions/' + output.sessionId;
function get(who, path, what) {
  var r = http.get(base + path, { headers: headersFor(who) });
  assert(r.status === 200, who + ' ' + what + ': GET ' + path + ' is 200, got ' + r.status);
  return r;
}
function post(who, path, body, what) {
  var r = http.post(base + path, { headers: headersFor(who), body: JSON.stringify(body || {}) });
  assert(r.status >= 200 && r.status < 300, who + ' ' + what + ': POST ' + path + ' is 2xx, got ' + r.status);
  return r;
}
// One streamed turn, read whole once the stream ends. Returns the raw SSE text.
function say(who, content) {
  var r = post(who, '/messages/stream', { content: content }, 'send a message');
  assert(r.body.indexOf('event: complete') !== -1, who + "'s turn completed");
  assert(r.body.indexOf('event: error') === -1, who + "'s turn has no error event");
  return r.body;
}
// A's own reads must not carry this text of B's.
function notInAsReads(text, what) {
  var paths = ['/messages', '/state', '/empathy/partner', '/needs/comparison'];
  for (var i = 0; i < paths.length; i++) {
    var r = http.get(base + paths[i], { headers: headersFor('A') });
    assert(r.body.indexOf(text) === -1, what + ' is not in A\'s GET ' + paths[i]);
  }
}
function needsOf(who) {
  var d = json(get(who, '/needs', 'read needs').body).data || {};
  return d;
}
function stage4(who) {
  return json(get(who, '/stage4', 'read Stage 4').body).data;
}
function sharedIds(who) {
  var p = stage4(who).inventory.sharedProposals;
  var ids = [];
  for (var i = 0; i < p.length; i++) ids.push(p[i].id);
  return ids;
}
function milestone(who, key, timeoutMs) {
  var deadline = new Date().getTime() + timeoutMs;
  while (new Date().getTime() < deadline) {
    var d = json(get(who, '/progress', 'read progress').body).data;
    if (d && d.myProgress && d.myProgress.milestones && d.myProgress.milestones[key]) return;
    pause(1000);
  }
  throw new Error(who + " milestone '" + key + "' not reached in " + timeoutMs + 'ms');
}
function stageIs(who, n, timeoutMs) {
  var deadline = new Date().getTime() + timeoutMs;
  var last;
  while (new Date().getTime() < deadline) {
    var d = json(get(who, '/progress', 'read progress').body).data;
    last = d && d.myProgress && d.myProgress.stage;
    if (last === n) return;
    pause(1000);
  }
  throw new Error(who + ' did not reach stage ' + n + ' (last ' + last + ')');
}
function draftAndShareProposal(who, other, proposal) {
  var opened = json(post(who, '/stage4/subchat', { anchorKind: 'NEEDS_BRAINSTORM', anchorId: null }, 'open a sub-chat').body);
  var resolved = json(
    post(who, '/stage4/subchat/' + opened.data.subChat.id + '/resolve', { acceptedProposals: [proposal] }, 'use this version').body
  );
  assert(resolved.data.createdProposalIds.length === 1, who + ' draft created');
  var id = resolved.data.createdProposalIds[0];
  assert(sharedIds(other).indexOf(id) === -1, who + "'s draft stays private before the share");
  post(who, '/stage4/proposals/' + id + '/share', {}, 'share the draft');
  assert(sharedIds(other).indexOf(id) !== -1, who + "'s proposal is the partner's to see once shared");
  return id;
}
function selectAndShare(who) {
  var props = stage4(who).inventory.sharedProposals;
  assert(props.length > 0, who + ' sees shared proposals');
  var selections = [];
  for (var i = 0; i < props.length; i++) {
    selections.push({ proposalId: props[i].id, decision: 'WILLING', expectedVersion: props[i].version });
  }
  var recorded = json(post(who, '/stage4/selections', { selections: selections }, 'submit selections').body);
  assert(recorded.data.state.mySelections.length === props.length, who + ' selections recorded');
  var open = stage4(who).coverageAudit.open;
  for (var j = 0; j < open.length; j++) post(who, '/stage4/needs/' + open[j].id + '/decline', {}, 'set aside a need');
  post(who, '/stage4/share-selections', {}, 'share selections');
  milestone(who, 'choices_shared', 30000);
}

var step = typeof STEP !== 'undefined' ? STEP : '';

if (step === 'join') {
  var email = 'darryl-' + new Date().getTime() + '@e2e.test';
  var seed = http.post(API_URL + '/api/e2e/seed', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email, name: 'Darryl' }),
  });
  assert(seed.status === 201, 'seed Darryl, got ' + seed.status);
  output.partnerId = json(seed.body).id;
  output.partnerEmail = email;
  var accepted = http.post(API_URL + '/api/invitations/' + output.invitationId + '/accept', {
    headers: headersFor('B'),
    body: '{}',
  });
  assert(accepted.status >= 200 && accepted.status < 300, 'Darryl accepts the invitation, got ' + accepted.status);
  post('B', '/compact/sign', { agreed: true }, 'sign the compact');
} else if (step === 'witness') {
  var last;
  for (var i = 0; i < B_STAGE1.length; i++) last = say('B', B_STAGE1[i]);
  assert(last.indexOf('"offerFeelHeardCheck":true') !== -1, "B's fourth turn offers the feel-heard check");
  post('B', '/feel-heard', { confirmed: true }, 'feel heard');
  for (var k = 0; k < B_STAGE1.length; k++) notInAsReads(B_STAGE1[k], "B's message " + (k + 1));
} else if (step === 'draft') {
  var lastTurn;
  for (var m = 0; m < B_STAGE2.length; m++) lastTurn = say('B', B_STAGE2[m]);
  assert(lastTurn.indexOf('"offerReadyToShare":true') !== -1, "B's third Stage 2 turn is ready to share");
  var draft = json(get('B', '/empathy/draft', 'read the draft').body).data;
  assert(draft.draft && draft.draft.content, 'B has an empathy draft');
  assert(draft.alreadyConsented !== true, "B's draft is not shared yet");
  notInAsReads(draft.draft.content, "B's unshared draft");
  output.partnerDraftRe = escapeRegex(draft.draft.content);
} else if (step === 'share') {
  // As the Share button does: mark the draft ready, then consent.
  var toShare = json(get('B', '/empathy/draft', 'read the draft').body).data.draft.content;
  post('B', '/empathy/draft', { content: toShare, readyToShare: true }, 'mark the draft ready to share');
  post('B', '/empathy/consent', { consent: true }, 'share the empathy draft');
} else if (step === 'validate') {
  post('A', '/empathy/validate', { validated: true }, "validate B's empathy");
  post('B', '/empathy/validate', { validated: true }, "validate A's empathy");
  stageIs('A', 3, 30000);
  stageIs('B', 3, 30000);
} else if (step === 'needs') {
  var seeds = { A: A_NEEDS, B: B_NEEDS };
  var whos = ['A', 'B'];
  for (var w = 0; w < whos.length; w++) {
    var who = whos[w];
    if ((needsOf(who).needs || []).length === 0) {
      for (var n = 0; n < seeds[who].length; n++) post(who, '/needs', seeds[who][n], 'seed a need');
    }
    assert((needsOf(who).needs || []).length > 0, who + ' has a needs summary');
  }
  var bNeeds = needsOf('B').needs;
  for (var q = 0; q < bNeeds.length; q++) notInAsReads(bNeeds[q].need, "B's unshared need");
  output.partnerNeedRe = escapeRegex(bNeeds[0].need);
} else if (step === 'a-shared-needs') {
  var deadline = new Date().getTime() + 30000;
  while (!needsOf('A').sharedAt) {
    assert(new Date().getTime() < deadline, "A's needs share is recorded within 30s");
    pause(1000);
  }
  var bNeedsHeld = needsOf('B').needs;
  for (var h = 0; h < bNeedsHeld.length; h++) notInAsReads(bNeedsHeld[h].need, "B's unshared need after A shares");
} else if (step === 'b-shares-needs') {
  var ids = [];
  var held = needsOf('B').needs;
  for (var x = 0; x < held.length; x++) ids.push(held[x].id);
  var preview = json(post('B', '/needs/share-preview', {}, 'preview the needs share').body);
  post('B', '/needs/consent', { needIds: ids, sharedTexts: (preview.data && preview.data.needs) || [] }, 'share needs');
  var revealBy = new Date().getTime() + 30000;
  for (;;) {
    var cmp = json(get('A', '/needs/comparison', 'read the comparison').body).data || {};
    if ((cmp.myNeeds || []).length > 0 && (cmp.partnerNeeds || []).length > 0) break;
    assert(new Date().getTime() < revealBy, 'both needs lists are revealed within 30s');
    pause(2000);
  }
  milestone('A', 'needs_shared', 30000);
  stageIs('A', 4, 30000);
  stageIs('B', 4, 30000);
} else if (step === 'stage4') {
  draftAndShareProposal('A', 'B', {
    description: 'Have a 10-minute phone-free conversation at dinner each day',
    needsAddressed: ['Connection', 'Recognition'],
  });
  draftAndShareProposal('A', 'B', {
    description: 'Use a pause signal when conversations get heated',
    needsAddressed: ['Safety', 'Connection'],
  });
  var bDescription = 'Say one specific thing I appreciate each morning';
  draftAndShareProposal('B', 'A', { description: bDescription, needsAddressed: ['Recognition'] });
  output.partnerProposalRe = escapeRegex(bDescription);

  selectAndShare('A');
  var heldState = stage4('A');
  assert(heldState.partnerSelectionStatus === 'NOT_STARTED', "B's selections are not A's to see before B shares");
  for (var s = 0; s < heldState.inventory.sharedProposals.length; s++) {
    assert(heldState.inventory.sharedProposals[s].partnerDecisionVisible === undefined, 'partner stance hidden until both share');
  }
  selectAndShare('B');

  var revealed = stage4('A');
  assert(revealed.partnerSelectionStatus === 'SUBMITTED', "B's selections are visible once both shared");
  var mutual = null;
  for (var t = 0; t < revealed.inventory.sharedProposals.length; t++) {
    if (revealed.inventory.sharedProposals[t].partnerDecisionVisible === 'WILLING') mutual = revealed.inventory.sharedProposals[t];
  }
  assert(mutual, 'a proposal B is WILLING on');
  var followUps = {};
  followUps[mutual.id] = new Date(new Date().getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
  var closed = json(
    post('A', '/stage4/close', { kind: 'SHARED_AGREEMENT', followUpDatesByProposalId: followUps }, 'close as a shared agreement').body
  ).data;
  assert(closed.closed === true, 'Stage 4 closed');
  assert(closed.outcome.kind === 'SHARED_AGREEMENT', 'closed as a shared agreement');
  assert(closed.outcome.agreements.length >= 1, 'at least one agreement');
  assert(stage4('B').outcome.kind === 'SHARED_AGREEMENT', 'B sees the closed shared agreement');
  var tending = json(get('B', '/tending', 'read Tending').body).data;
  assert(tending && tending.entries && tending.entries.length >= 1, 'closure schedules Tending entries');
} else {
  throw new Error('partner.js: unknown STEP ' + step);
}
