/**
 * Reconciler Sharing Module
 *
 * Share suggestion generation, refinement, and response handling.
 * Manages the flow of sharing context between users when empathy gaps are detected.
 *
 * Target shape (TS-10, spec §1.2 context_share_offer, §1.3 consent):
 *   - the offer is the SUBJECT's: the AI inserts it; only the subject reads it;
 *   - the subject responds on the app connection: the offer's response columns
 *     plus a `consent` row naming the offer (no requester — CHECK; a DENIED
 *     decision can never be read by the author, spec §7 "declining leaves no
 *     author-visible trace");
 *   - the shared text is delivered by the AI as a `message(kind
 *     SHARED_CONTEXT)` in the AUTHOR's conversation, with the delivery stamp on
 *     the offer; the author's round moves through `app.empathy_set_status`
 *     (AI).
 */

import { promptName } from '../input-sanitizer';
import { getNickname } from '../contacts';
import { getAiPrisma, prisma } from '../../lib/prisma';
import { encryptColumnValue } from '../../lib/prisma-encryption-middleware';
import { reencryptForSession } from '../../lib/share-moments';
import { logger } from '../../lib/logger';
import { errorClass } from '../../types/turn-trace';
import { getSonnetResponse } from '../../lib/bedrock';
import { canTransition } from '../empathy-state-machine';
import { buildShareOfferPrompt, buildStagePrompt, type ShareOfferContext, type PromptContext } from '../stage-prompts';
import type { ContextBundle } from '../context-assembler';
import { extractJsonFromResponse } from '../../utils/json-extractor';
import { cleanVisibleAIText } from '../../utils/visible-text';
import type { ReconcilerResult, ShareOfferMessage } from '@meet-without-fear/shared';
import { createFacilitatorMessage, deliverMessage } from '../message-store';
import { loadCurrentStages } from '../stage-shim';
import {
  currentAttempt,
  OFFER_RESULT_SELECT,
  partyOf,
  setAttemptStatus,
  sessionParties,
  withOneAttemptMeta,
  type SessionParty,
} from '../empathy-store';

import {
  type UserInfo,
  type WitnessingContent,
  getSonnetJson,
  getWitnessingContent,
  persistAnalysis,
  generateAbstractGuidance,
  currentResultFor,
  dbResultToReconcilerResult,
  toUserInfo,
} from './analysis';
import { hasContextAlreadyBeenShared } from './circuit-breaker';
import { checkAndRevealBothIfReady } from './state';
import { ShownSuggestionChangedError, suggestionFingerprint } from './sharing-errors';

// ============================================================================
// Helpers
// ============================================================================

/** The name `viewer` uses for `other` (their own user_contact nickname, else the other's name). */
async function displayNameForViewer(
  sessionId: string,
  viewer: SessionParty,
  other: SessionParty,
  fallback: string,
): Promise<string> {
  try {
    const nickname = await getNickname(viewer.userId, other.userId);
    if (nickname?.trim()) return nickname.trim();
    return other.name?.trim() || fallback;
  } catch (error) {
    logger.warn('Failed to resolve partner display name, using fallback', {
      sessionId,
      error: (error as Error).message,
    });
    return fallback;
  }
}

/** The open (PENDING/OFFERED) offer of a subject in a session, with its attempt's author. */
async function openOfferOf(sessionId: string, subjectUserId: string) {
  // The attempt is the author's, unrevealed to the subject: its facts come through app.attempt_meta (work-k5fk.10.7).
  return withOneAttemptMeta(
    await prisma.contextShareOffer.findFirst({
      where: {
        sessionId,
        subjectUserId,
        status: { in: ['OFFERED', 'PENDING'] },
      },
      orderBy: { createdAt: 'desc' },
      include: { result: { select: OFFER_RESULT_SELECT } },
    }),
  );
}

// ============================================================================
// Helper: Generate Post-Share Continuation
// ============================================================================

/**
 * A stage-appropriate continuation for the subject after they share context.
 */
export async function generatePostShareContinuation(
  sessionId: string,
  subject: SessionParty,
  subjectName: string,
  partnerName: string,
  sharedContent: string,
  partner?: SessionParty,
): Promise<string> {
  logger.info('Generating post-share continuation', { sessionId, subjectUserId: subject.userId });

  const subjectSeat = { sessionId, userId: subject.userId };
  const currentStage = (await loadCurrentStages([subjectSeat])).get(subjectSeat)?.stage ?? 2;

  if (currentStage === 2) {
    const ownAttempt = partner ? await currentAttempt(sessionId, subject.userId, partner.userId) : null;
    if (ownAttempt?.status === 'REFINING') {
      return `Thank you for sharing that with ${partnerName}. They'll have the chance to sit with it and refine their understanding. You also have an updated draft of your own empathy statement to review. When you're ready, use "Revisit what you'll share" and resubmit it so ${partnerName} can see your updated understanding.`;
    }
    return `Thank you for sharing that with ${partnerName}. They'll have the chance to sit with it and refine their understanding. If your own empathy draft asks for review, use "Revisit what you'll share" before waiting. Otherwise, you don't need to do anything more on their behalf.`;
  }

  // The subject's own recent chat (their MAIN conversation).
  const recentMessages = subject.mainConversationId
    ? await prisma.message.findMany({
        where: { conversationId: subject.mainConversationId, kind: 'CHAT', role: { in: ['USER', 'AI'] } },
        orderBy: { seq: 'desc' },
        take: 10,
        select: { role: true, content: true },
      })
    : [];
  const conversationHistory = recentMessages
    .reverse()
    .map(m => ({ role: (m.role === 'USER' ? 'user' : 'assistant') as 'user' | 'assistant', content: m.content }));

  const turnId = `${sessionId}-${Date.now()}`;
  const minimalContextBundle: ContextBundle = {
    conversationContext: {
      recentTurns: conversationHistory.map(m => ({
        role: m.role,
        content: m.content,
        timestamp: new Date().toISOString(),
      })),
      turnCount: conversationHistory.filter(m => m.role === 'user').length,
      sessionDurationMinutes: 0,
    },
    emotionalThread: { initialIntensity: 5, currentIntensity: 5, trend: 'stable' as const, notableShifts: [] },
    stageContext: { stage: currentStage, milestones: {} },
    userName: subjectName,
    partnerName,
    intent: {
      intent: 'emotional_validation' as const,
      depth: 'minimal' as const,
      reason: 'Post-share continuation',
      threshold: 0.5,
      maxCrossSession: 0,
      allowCrossSession: false,
      surfaceStyle: 'silent' as const,
    },
    assembledAt: new Date().toISOString(),
  };

  const promptContext: PromptContext = {
    userName: subjectName,
    partnerName,
    turnCount: conversationHistory.filter(m => m.role === 'user').length,
    emotionalIntensity: 5,
    contextBundle: minimalContextBundle,
    justSharedWithPartner: { sharedContent },
  };

  const response = await getSonnetResponse({
    systemPrompt: buildStagePrompt(currentStage, promptContext),
    messages: conversationHistory,
    maxTokens: 512,
    sessionId,
    turnId,
    operation: 'reconciler-post-share-continuation',
  });

  if (!response) return getFallbackContinuation(currentStage, partnerName);

  try {
    const parsed = extractJsonFromResponse(response) as { response?: string };
    if (parsed && typeof parsed.response === 'string') return parsed.response;
  } catch (error) {
    logger.warn('Failed to parse JSON response, attempting fallback extraction', { error: errorClass(error) });
  }
  const stripped = response.replace(/<analysis>[\s\S]*?<\/analysis>/gi, '').trim();
  const responseMatch = stripped.match(/"response"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (responseMatch) {
    return responseMatch[1].replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
  }
  return getFallbackContinuation(currentStage, partnerName);
}

/**
 * Get a stage-appropriate fallback message (acknowledgment + continuation) if AI generation fails
 */
export function getFallbackContinuation(stage: number, partnerName: string): string {
  const acknowledgment = `Thank you for sharing that with ${partnerName}. They'll have the chance to refine their understanding of what you're going through.`;

  let continuation: string;
  switch (stage) {
    case 1:
      continuation = `Is there anything else about how this situation has affected you that feels important to express?`;
      break;
    case 2:
      continuation = `If your own empathy draft asks for review, use "Revisit what you'll share" before waiting. Otherwise, you don't need to do anything more on their behalf.`;
      break;
    case 3:
      continuation = `Let's continue identifying what you truly need here. What feels most important to you?`;
      break;
    case 4:
      continuation = `Let's continue thinking about what could work for both of you. What small step might help?`;
      break;
    default:
      continuation = `Let's continue our conversation. What's on your mind?`;
      break;
  }

  return `${acknowledgment}\n\n${continuation}`;
}

// ============================================================================
// Helper: Generate Context-Received Reflection
// ============================================================================

/**
 * A reflection AI message for the guesser after they receive shared context.
 */
export async function generateContextReceivedReflection(
  sessionId: string,
  guesserName: string,
  subjectName: string,
): Promise<string> {
  void sessionId;
  void guesserName;
  return `${subjectName} shared this because there may be a part of their experience your first understanding did not fully catch. Take a moment with it, then tell me what stands out or what shifts in your understanding.`;
}

// ============================================================================
// Helper: Generate Validation-Feedback Reflection
// ============================================================================

/**
 * A reflection AI message for the guesser after they receive validation feedback. It is written after the
 * feedback card (validateEmpathy writes it once the card's transaction has committed; work-k5fk.38), so it
 * refers to the card above.
 */
export async function generateValidationFeedbackReflection(
  sessionId: string,
  rawGuesserName: string,
  rawSubjectName: string,
): Promise<string> {
  const guesserName = promptName(rawGuesserName, 'your partner');
  const subjectName = promptName(rawSubjectName, 'your partner');
  const fallback = `${subjectName} shared some thoughts about what didn't feel fully captured in your empathy attempt. Take a moment with their feedback just above — it can help you understand their experience more deeply before you revise.`;

  try {
    const turnId = `${sessionId}-val-feedback-reflection-${Date.now()}`;
    const prompt = `${guesserName}'s partner ${subjectName} just provided feedback on ${guesserName}'s empathy attempt, indicating that it didn't fully capture their experience. The feedback appears directly above your message in a labeled card.

Generate a short message (1-3 sentences) that frames the situation for ${guesserName}. Explain that ${subjectName} has shared thoughts about what didn't feel fully captured, and invite ${guesserName} to read the feedback and reflect on it before revising their understanding.

Tone: warm, encouraging, non-judgmental. This is a normal part of the process — getting feedback is how understanding deepens.
Do NOT paraphrase or reveal the feedback content. Do NOT use the word "reconciler".

Respond with ONLY the message text, no additional formatting.`;

    const response = await getSonnetResponse({
      systemPrompt: prompt,
      messages: [{ role: 'user', content: 'Generate the validation feedback reflection message.' }],
      maxTokens: 256,
      sessionId,
      turnId,
      operation: 'reconciler-validation-feedback-reflection',
    });

    const trimmed = response?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : fallback;
  } catch (error) {
    logger.error('generateValidationFeedbackReflection failed', { error: (error as Error).message });
    return fallback;
  }
}

// ============================================================================
// Share Suggestion Generation
// ============================================================================

/**
 * The AI's offer insert (trailer T7, TS-10 block): the next iteration of the
 * attempt's offers. One AI transaction that locks the attempt first (review
 * schema S3; lock order as app.empathy_set_status: the session, then the
 * attempt), so concurrent inserts number their iterations in turn. Nothing is
 * inserted — null — for a round that was resubmitted (its offers expired with
 * it) or that already has an open offer (one open offer per round).
 */
export async function insertOffer(opts: {
  attemptId: string;
  resultId: string;
  /** The attempt's session; the subject is a participant of it. */
  sessionId: string;
  subjectUserId: string;
  status: 'PENDING' | 'OFFERED';
  offerMessage?: string | null;
  suggestedContent: string;
  suggestedReason: string | null;
}): Promise<string | null> {
  return getAiPrisma().$transaction(async tx => {
    await tx.$queryRaw`SELECT s.id FROM session s WHERE s.id = ${opts.sessionId}::uuid FOR NO KEY UPDATE`;
    const [live] = await tx.$queryRaw<Array<{ ok: boolean }>>`
      SELECT a.status <> 'SUPERSEDED'
             AND NOT EXISTS (SELECT 1 FROM context_share_offer o
                             WHERE o.attempt_id = a.id AND o.status IN ('PENDING', 'OFFERED')) AS ok
      FROM empathy_attempt a WHERE a.id = ${opts.attemptId}::uuid FOR NO KEY UPDATE OF a`;
    if (!live?.ok) return null;
    const rows = await tx.$queryRaw<
      Array<{ id: string }>
    >`INSERT INTO context_share_offer (attempt_id, result_id, session_id, subject_user_id, iteration, status,
                                       offer_message, suggested_content, suggested_reason, offered_at)
      VALUES (${opts.attemptId}::uuid, ${opts.resultId}::uuid, ${opts.sessionId}::uuid, ${opts.subjectUserId}::uuid,
              coalesce((SELECT max(o.iteration) FROM context_share_offer o WHERE o.attempt_id = ${opts.attemptId}::uuid), 0) + 1,
              ${opts.status}::share_offer_status, ${encryptColumnValue('context_share_offer', 'offer_message', opts.offerMessage ?? null)},
              ${encryptColumnValue('context_share_offer', 'suggested_content', opts.suggestedContent)},
              ${encryptColumnValue('context_share_offer', 'suggested_reason', opts.suggestedReason)},
              ${opts.status === 'OFFERED' ? new Date() : null}::timestamptz)
      RETURNING id`;
    return rows[0].id;
  });
}

/**
 * Generate a share suggestion for a direction after the symmetric reconciler
 * moved it to AWAITING_SHARING, so the subject sees it without a reload.
 * User ids in (with the session, the participants' keys).
 */
export async function generateShareSuggestionForDirection(
  sessionId: string,
  guesserId: string,
  subjectId: string,
): Promise<void> {
  // Analysis path: the AI reads (Ruling R35).
  const parties = await sessionParties(sessionId, getAiPrisma());
  const g = partyOf(parties, { userId: guesserId });
  const s = partyOf(parties, { userId: subjectId });
  if (!g || !s) {
    logger.error('generateShareSuggestionForDirection: guesser or subject not found', { guesserId, subjectId });
    return;
  }
  const attempt = await currentAttempt(sessionId, g.userId, s.userId, getAiPrisma());
  if (!attempt) return;
  const stored = await currentResultFor(attempt.id);
  if (!stored) {
    logger.warn('generateShareSuggestionForDirection: No reconciler result found', { guesserId, subjectId });
    return;
  }
  const existing = await getAiPrisma().contextShareOffer.findFirst({
    where: { resultId: stored.id, suggestedContent: { not: null } },
    select: { id: true },
  });
  if (existing) return;

  const witnessingContent = await getWitnessingContent(sessionId, s.userId);
  await generateShareSuggestion(
    sessionId,
    toUserInfo(g, 'User'),
    toUserInfo(s, 'User'),
    dbResultToReconcilerResult(stored),
    witnessingContent,
    { attemptId: attempt.id, storedResultId: stored.id, fresh: false },
  );
}

/**
 * Generate the suggestion for the subject and persist it: a fresh analysis is
 * written with the suggestion (`persistAnalysis`), then the subject's offer
 * (PENDING) — both by the AI. A suggestion that fails to generate leaves the
 * analysis stored and no offer, as before.
 */
export async function generateShareSuggestion(
  sessionId: string,
  guesser: UserInfo,
  subject: UserInfo,
  reconcilerResult: ReconcilerResult,
  witnessingContent: WitnessingContent,
  persist: { attemptId: string; storedResultId?: string; fresh: boolean },
): Promise<{ suggestedContent: string; reason: string } | null> {
  logger.info('Generating share suggestion', { subjectId: subject.id, guesserId: guesser.id });
  const turnId = `${sessionId}-${Date.now()}`;

  const response = await getSonnetJson<{ suggestedContent: string; reason: string }>({
    systemPrompt: `You are helping ${subject.name} understand what context they could share to help ${guesser.name} understand them better.

${guesser.name} tried to express empathy for ${subject.name}'s experience, but missed some important aspects:

Gap Analysis:
- Severity: ${reconcilerResult.gaps.severity}
- Summary: ${reconcilerResult.gaps.summary}
- Missed feelings: ${reconcilerResult.gaps.missedFeelings.join(', ')}
${reconcilerResult.gaps.mostImportantGap ? `- Most important gap: ${reconcilerResult.gaps.mostImportantGap}` : ''}

${subject.name}'s actual witnessing content (what they shared in Stage 1):
---
${witnessingContent.userMessages}
---

Generate a brief, specific suggestion for what ${subject.name} could share to help ${guesser.name} understand better. The suggestion should:
1. Be 1-3 sentences that ${subject.name} would say directly TO ${guesser.name}
2. Draw from what they actually shared (don't invent new content)
3. Address the most important gap in understanding
4. Feel natural and not forced

IMPORTANT GUIDELINES for the suggestion:
- Never start with confrontational phrases like "Look," or "Listen,"
- Focus on sharing ${subject.name}'s experience, not making claims about ${guesser.name}'s behavior
- Do not say or imply what ${guesser.name} thinks, believes, or has already understood
- Do not escalate ambiguity into permanent rupture, departure, rejection, or leaving unless ${subject.name} explicitly said that
- Use "I" statements, never "you" accusations
- Keep the tone warm and vulnerable, not defensive or aggressive

Also explain briefly WHY sharing this would help (1 sentence).

Respond in JSON:
\`\`\`json
{
  "suggestedContent": "The suggestion text",
  "reason": "Why this would help"
}
\`\`\``,
    messages: [{ role: 'user', content: 'Generate the share suggestion.' }],
    maxTokens: 512,
    sessionId,
    turnId,
    operation: 'reconciler-share-suggestion',
  });

  const suggestion = response
    ? { suggestedContent: cleanVisibleAIText(response.suggestedContent), reason: cleanVisibleAIText(response.reason) }
    : null;
  if (!suggestion) logger.warn('AI failed to generate share suggestion');

  let resultId = persist.storedResultId ?? null;
  if (persist.fresh) {
    resultId = await persistAnalysis({
      attemptId: persist.attemptId,
      sessionId,
      authorUserId: guesser.id,
      subjectUserId: subject.id,
      result: reconcilerResult,
      guidance: reconcilerResult.abstractGuidance ?? generateAbstractGuidance(reconcilerResult),
      suggestion: suggestion ? { content: suggestion.suggestedContent, reason: suggestion.reason } : null,
    });
  }
  if (!suggestion || !resultId)
    return suggestion ? { suggestedContent: suggestion.suggestedContent, reason: suggestion.reason } : null;

  const open = await getAiPrisma().contextShareOffer.findFirst({
    where: { resultId, status: { in: ['PENDING', 'OFFERED'] } },
    select: { id: true },
  });
  if (!open) {
    await insertOffer({
      attemptId: persist.attemptId,
      resultId,
      sessionId,
      subjectUserId: subject.id,
      status: 'PENDING',
      suggestedContent: suggestion.suggestedContent,
      suggestedReason: suggestion.reason,
    });
  }
  return { suggestedContent: suggestion.suggestedContent, reason: suggestion.reason };
}

/**
 * Refine a share suggestion based on user feedback.
 */
async function refineShareSuggestion(
  originalContent: string,
  refinementRequest: string,
  rawGuesserName: string,
  rawSubjectName: string,
  card: { focus: string | null; reason: string | null },
  sessionId: string,
): Promise<string | null> {
  const guesserName = promptName(rawGuesserName, 'your partner');
  const subjectName = promptName(rawSubjectName, 'you');
  const turnId = `${sessionId}-refine-${Date.now()}`;
  const response = await getSonnetJson<{ refinedContent: string }>({
    systemPrompt: `You are helping ${subjectName} refine a message they want to share with ${guesserName}.

${guesserName} tried to express empathy for ${subjectName}'s experience but missed some important aspects.
${card.focus ? `What the suggestion focuses on: ${card.focus}` : ''}
${card.reason ? `Why sharing it would help: ${card.reason}` : ''}

The AI previously generated this suggestion for ${subjectName} to share:
---
${originalContent}
---

${subjectName} wants to modify this suggestion. Their feedback is:
---
${refinementRequest}
---

Generate a refined version of the sharing suggestion that incorporates ${subjectName}'s feedback while still addressing the gaps in ${guesserName}'s understanding.

Guidelines:
1. Keep it 1-3 sentences that ${subjectName} would say directly TO ${guesserName}
2. Honor the user's specific feedback about what to change
3. Maintain the focus on sharing feelings and experience (not accusations)
4. Use "I" statements, keep the tone warm and vulnerable
5. Never start with confrontational phrases like "Look," or "Listen,"

Respond in JSON:
\`\`\`json
{
  "refinedContent": "The refined suggestion text"
}
\`\`\``,
    messages: [{ role: 'user', content: 'Generate the refined share suggestion.' }],
    maxTokens: 512,
    sessionId,
    turnId,
    operation: 'reconciler-refine-suggestion',
  });
  if (!response || !response.refinedContent) {
    logger.warn('AI failed to refine share suggestion');
    return null;
  }
  return response.refinedContent;
}

// ============================================================================
// Get Share Suggestion for User
// ============================================================================

/**
 * The subject's PENDING offer (marked OFFERED now that it is viewed).
 */
export async function getShareSuggestionForUser(
  sessionId: string,
  userId: string,
): Promise<{
  hasSuggestion: boolean;
  suggestion: { guesserName: string; suggestedContent: string; reason: string; canRefine: boolean } | null;
}> {
  const parties = await sessionParties(sessionId);
  const me = partyOf(parties, { userId });
  if (!me) return { hasSuggestion: false, suggestion: null };

  const offer = await withOneAttemptMeta(
    await prisma.contextShareOffer.findFirst({
      where: { sessionId, subjectUserId: me.userId, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
    }),
  );
  if (!offer || !offer.suggestedContent) return { hasSuggestion: false, suggestion: null };

  // The subject's own row: OFFERED once viewed (app connection).
  await prisma.contextShareOffer.update({
    where: { id: offer.id },
    data: { status: 'OFFERED', offeredAt: offer.offeredAt ?? new Date() },
    select: { id: true },
  });

  const author = partyOf(parties, { userId: offer.attempt.authorUserId });
  return {
    hasSuggestion: true,
    suggestion: {
      guesserName: author?.name || 'Your partner',
      suggestedContent: offer.suggestedContent,
      reason: offer.suggestedReason || 'This would help them understand you better.',
      canRefine: true,
    },
  };
}

// ============================================================================
// Respond to Share Suggestion
// ============================================================================

/**
 * The subject answers their offer (accept / refine / decline).
 *
 *  - decline: the offer DECLINED + a DENIED consent naming it (subject, app
 *    connection, one transaction); the author's round → READY (AI,
 *    status-version guarded); then the reveal check. Nothing the author can
 *    read changes except the direction's status.
 *  - refine: the model rewrites the suggestion from the subject's request; the
 *    rewrite becomes the offer's suggestion (subject, app) and is returned
 *    (`refined`, `suggestedContent`). Nothing is delivered and the offer stays
 *    open (M5, AI-5).
 *  - accept: the offer ACCEPTED with the exact text the subject was shown (its
 *    current suggestion) + a GRANTED consent (subject, app); then the AI
 *    delivers: SHARED_CONTEXT into the author's conversation, the reflection
 *    prompt for the author, the acknowledgement for the subject, the offer's
 *    delivery stamp, and the author's round → REFINING — one AI transaction.
 */
export async function respondToShareSuggestion(
  sessionId: string,
  userId: string,
  response: {
    action: 'accept' | 'decline' | 'refine';
    refinedContent?: string;
    /** AR1-12: with 'accept', the fingerprint of the suggestion the device showed (sharing-errors.ts). */
    shownSuggestionSha256?: string;
  },
): Promise<{
  status: 'shared' | 'declined' | 'refined';
  sharedContent: string | null;
  /** refine: the offer's suggestion now — the text a later accept shares. */
  suggestedContent?: string | null;
  guesserUpdated: boolean;
}> {
  logger.info('respondToShareSuggestion called', { userId, action: response.action });

  const parties = await sessionParties(sessionId);
  const me = partyOf(parties, { userId });
  if (!me) throw new Error('No pending share offer found');

  const offer = await openOfferOf(sessionId, me.userId);
  if (!offer) {
    // I2: an accept whose delivery failed left the offer ACCEPTED but
    // undelivered. Answering "shared" without delivering would lose it; the
    // retry re-runs the (idempotent) delivery instead. Only an accept: a refine never delivers (M5).
    if (response.action === 'accept') {
      const resumed = await resumeUndeliveredShare(sessionId, me, parties);
      if (resumed) return { status: 'shared', sharedContent: resumed.sharedContent, guesserUpdated: true };
    }
    const processed = await prisma.contextShareOffer.findFirst({
      where: { sessionId, subjectUserId: me.userId, status: { in: ['ACCEPTED', 'DECLINED'] } },
      orderBy: { updatedAt: 'desc' },
      select: { status: true, sharedContent: true },
    });
    if (processed?.status === 'ACCEPTED' && response.action === 'accept') {
      return { status: 'shared', sharedContent: processed.sharedContent, guesserUpdated: false };
    }
    if (processed?.status === 'DECLINED' && response.action === 'decline') {
      // A retried decline: the decline itself committed whole (below); the reveal check after it may not have run.
      await checkAndRevealBothIfReady(sessionId);
      return { status: 'declined', sharedContent: null, guesserUpdated: false };
    }
    throw new Error('No pending share offer found');
  }

  const author = partyOf(parties, { userId: offer.attempt.authorUserId });
  if (!author) throw new Error('No pending share offer found');
  const attempt = offer.attempt;

  if (response.action === 'decline') {
    const now = new Date();
    // One transaction on the subject's own connection (review services#4; the base's decline was one): the offer
    // DECLINED, the DENIED consent naming it, the suggestion card gone and the author's round AWAITING_SHARING →
    // READY — all or nothing. The round's move is the subject's own (app.empathy_set_status's declined-offer arm: only
    // that move, only after this DECLINED offer, a no-op on a round that moved on). Lock order as the share delivery
    // (deliverAcceptedShare): the session, then the offer, then the attempt.
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT s.id FROM session s WHERE s.id = ${sessionId}::uuid FOR NO KEY UPDATE`;
      const updated = await tx.contextShareOffer.updateMany({
        where: { id: offer.id, status: { in: ['OFFERED', 'PENDING'] } },
        data: { status: 'DECLINED', declinedAt: now },
      });
      if (updated.count === 0) throw new Error('Share offer already processed');
      await tx.consent.create({
        data: {
          sessionId,
          userId: me.userId,
          shareOfferId: offer.id,
          decision: 'DENIED',
          decidedAt: now,
        },
        select: { id: true },
      });
      // The subject's own pending suggestion card, if any.
      if (me.mainConversationId) {
        await tx.message.deleteMany({ where: { conversationId: me.mainConversationId, kind: 'SHARE_SUGGESTION' } });
      }
      await setAttemptStatus(attempt.id, 'READY', { actor: 'participant', client: tx });
    });

    await checkAndRevealBothIfReady(sessionId);
    return { status: 'declined', sharedContent: null, guesserUpdated: true };
  }

  if (response.action === 'refine') {
    // M5 (AI-5, work-vvcv): a refine delivers nothing. The model's rewrite becomes the offer's new suggestion — the
    // subject's own row — and is returned for the subject to read; only a later accept shares it, as shown. (It used to
    // be delivered in this same call, so the partner received text the sharer never saw.) The offer stays open.
    const refined = response.refinedContent
      ? await refineShareSuggestion(
          offer.suggestedContent || '',
          response.refinedContent,
          author.name || 'your partner',
          me.name || 'you',
          // What the subject's card already shows, never the analysis of the author's unrevealed attempt (APIB-1, RLS-1).
          {
            focus: offer.result.suggestedShareFocus,
            reason: offer.suggestedReason ?? offer.result.suggestedShareReason,
          },
          sessionId,
        )
      : null;
    const suggestedContent = refined ? cleanVisibleAIText(refined) : '';
    if (!suggestedContent.trim()) {
      // No rewrite: the suggestion the subject already has stands.
      return {
        status: 'refined',
        sharedContent: null,
        suggestedContent: offer.suggestedContent ?? null,
        guesserUpdated: false,
      };
    }
    const updated = await prisma.contextShareOffer.updateMany({
      where: { id: offer.id, status: { in: ['OFFERED', 'PENDING'] } },
      data: { suggestedContent },
    });
    if (updated.count === 0) throw new Error('Share offer already processed');
    return { status: 'refined', sharedContent: null, suggestedContent, guesserUpdated: false };
  }

  // accept: exactly the suggestion the subject was shown (the stored offer text, never a fresh model call).
  // AR1-12: a device that names what it showed is refused when that is no longer the offer's suggestion (a refine on
  // another device replaced it), and the write below only lands if the offer is unchanged since this read.
  const shown = response.shownSuggestionSha256;
  if (shown !== undefined && shown !== suggestionFingerprint(offer.suggestedContent ?? '')) {
    throw new ShownSuggestionChangedError();
  }
  const sharedContent = cleanVisibleAIText(offer.suggestedContent || '');
  if (!sharedContent.trim()) {
    logger.error('suggestedContent was empty, cannot proceed', { shareOfferId: offer.id });
    throw new Error('Share suggestion content is empty - cannot share');
  }

  const { subjectAckMessage, reflectionMessage } = await composeShareMessages(
    sessionId,
    me,
    author,
    sharedContent,
    offer.id,
  );

  await shareAccepted({
    sessionId,
    offerId: offer.id,
    subject: me,
    author,
    attempt,
    sharedContent,
    refinement: null,
    subjectAckMessage,
    reflectionMessage,
    ...(shown !== undefined ? { offerUnchangedSince: offer.updatedAt } : {}),
  });

  return { status: 'shared', sharedContent, guesserUpdated: true };
}

/**
 * The accept path's writes (shared by respondToShareSuggestion and the
 * refinement-finalize endpoint): the subject's answer (app), then the AI's
 * delivery.
 */
export async function shareAccepted(opts: {
  sessionId: string;
  offerId: string;
  subject: SessionParty;
  author: SessionParty;
  attempt: { id: string; status: string; statusVersion: number };
  sharedContent: string;
  refinement: string | null;
  subjectAckMessage: string;
  reflectionMessage: string;
  /**
   * AR1-12: the offer's updated_at when its suggestion was read. Set, the accept lands only on an offer no write has
   * touched since (a refine between the read and this write is refused, not shared).
   */
  offerUnchangedSince?: Date;
}): Promise<{ sharedMessageId: string | null }> {
  const now = new Date();
  await prisma.$transaction(async tx => {
    const updated = await tx.contextShareOffer.updateMany({
      where: {
        id: opts.offerId,
        status: { in: ['OFFERED', 'PENDING'] },
        ...(opts.offerUnchangedSince ? { updatedAt: opts.offerUnchangedSince } : {}),
      },
      data: { status: 'ACCEPTED', sharedContent: opts.sharedContent, sharedAt: now },
    });
    if (updated.count === 0 && opts.offerUnchangedSince) {
      const stillOpen = await tx.contextShareOffer.count({
        where: { id: opts.offerId, status: { in: ['OFFERED', 'PENDING'] } },
      });
      if (stillOpen > 0) throw new ShownSuggestionChangedError();
    }
    if (updated.count === 0) throw new Error('Share offer already processed');
    await tx.consent.create({
      data: {
        sessionId: opts.sessionId,
        userId: opts.subject.userId,
        shareOfferId: opts.offerId,
        decision: 'GRANTED',
        decidedAt: now,
      },
      select: { id: true },
    });
    if (opts.subject.mainConversationId) {
      await tx.message.deleteMany({
        where: { conversationId: opts.subject.mainConversationId, kind: 'SHARE_SUGGESTION' },
      });
    }
  });
  if (opts.refinement) {
    // spec §1.2: the refined text is the subject's SHARE_CONTEXT draft.
    await prisma.$executeRaw`INSERT INTO draft (session_id, user_id, kind, share_offer_id, content, ready_to_share, version)
      VALUES (${opts.sessionId}::uuid, ${opts.subject.userId}::uuid,
              'SHARE_CONTEXT'::draft_kind, ${opts.offerId}::uuid, ${encryptColumnValue('draft', 'content', opts.refinement)}, true, 1)
      ON CONFLICT (session_id, user_id, kind, (coalesce(about_user_id, invitation_id, attempt_id, share_offer_id)))
      DO UPDATE SET content = EXCLUDED.content, version = draft.version + 1`;
  }

  return deliverAcceptedShare({
    sessionId: opts.sessionId,
    offerId: opts.offerId,
    attemptId: opts.attempt.id,
    subject: opts.subject,
    author: opts.author,
    sharedContent: opts.sharedContent,
    subjectAckMessage: opts.subjectAckMessage,
    reflectionMessage: opts.reflectionMessage,
    at: now,
  });
}

/**
 * The subject's acknowledgement and the author's reflection prompt for an
 * accepted share. `offerId` is excluded from the "shared before" count, so a
 * resumed delivery composes the same first-share text as the original try.
 */
async function composeShareMessages(
  sessionId: string,
  me: SessionParty,
  author: SessionParty,
  sharedContent: string,
  offerId: string,
): Promise<{ subjectAckMessage: string; reflectionMessage: string }> {
  const [subjectSeesGuesserName, guesserSeesSubjectName] = await Promise.all([
    displayNameForViewer(sessionId, me, author, author.name || 'your partner'),
    displayNameForViewer(sessionId, author, me, me.name || 'your partner'),
  ]);
  const priorShareCount = await prisma.contextShareOffer.count({
    where: { sessionId, subjectUserId: me.userId, status: 'ACCEPTED', id: { not: offerId } },
  });
  const [subjectAckMessage, reflectionMessage] = await Promise.all([
    priorShareCount > 0
      ? Promise.resolve(`Thanks for sharing that additional context with ${subjectSeesGuesserName}.`)
      : generatePostShareContinuation(sessionId, me, me.name || 'You', subjectSeesGuesserName, sharedContent, author),
    generateContextReceivedReflection(sessionId, author.name || 'User', guesserSeesSubjectName),
  ]);
  return { subjectAckMessage, reflectionMessage };
}

/**
 * I2: the subject's ACCEPTED offer whose delivery never committed (subject's
 * own row, app connection), delivered now. `offerId` narrows it to one offer
 * (the refinement-finalize endpoint). Null when there is nothing to resume.
 */
export async function resumeUndeliveredShare(
  sessionId: string,
  me: SessionParty,
  parties: SessionParty[],
  opts: { offerId?: string } = {},
): Promise<{ sharedContent: string; sharedMessageId: string | null } | null> {
  const stuck = await withOneAttemptMeta(
    await prisma.contextShareOffer.findFirst({
      where: {
        ...(opts.offerId ? { id: opts.offerId } : {}),
        sessionId,
        subjectUserId: me.userId,
        status: 'ACCEPTED',
        deliveryStatus: 'PENDING',
        // FN-1: a revoked consent holds the delivery back (app.deliver_message requires the GRANTED one); such an
        // offer is not resumed.
        consents: { some: { userId: me.userId, decision: 'GRANTED' } },
      },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, sharedContent: true, attemptId: true },
    }),
  );
  if (!stuck?.sharedContent) return null;
  const author = partyOf(parties, { userId: stuck.attempt.authorUserId });
  if (!author) return null;
  logger.warn('Resuming the delivery of an accepted share', { shareOfferId: stuck.id });
  const { subjectAckMessage, reflectionMessage } = await composeShareMessages(
    sessionId,
    me,
    author,
    stuck.sharedContent,
    stuck.id,
  );
  const { sharedMessageId } = await deliverAcceptedShare({
    sessionId,
    offerId: stuck.id,
    attemptId: stuck.attempt.id,
    subject: me,
    author,
    sharedContent: stuck.sharedContent,
    subjectAckMessage,
    reflectionMessage,
  });
  return { sharedContent: stuck.sharedContent, sharedMessageId };
}

/**
 * The AI's delivery of an accepted share, in one transaction; messages 100 ms
 * apart for a stable order. Idempotent: the offer row is locked first and its
 * `delivery_status` is the key — the SHARED_CONTEXT copy and the DELIVERED
 * stamp commit together, so a second call finds DELIVERED and writes nothing.
 * The author's round moves to REFINING only if its CURRENT status allows it
 * (locks: the session row first, as app.empathy_set_status takes it, then the
 * offer, then the attempt).
 */
export async function deliverAcceptedShare(opts: {
  /** The session of the offer; subject and author are participants of it. */
  sessionId: string;
  offerId: string;
  attemptId: string;
  subject: SessionParty;
  author: SessionParty;
  sharedContent: string;
  subjectAckMessage: string;
  reflectionMessage: string;
  at?: Date;
}): Promise<{ sharedMessageId: string | null; delivered: boolean }> {
  const now = opts.at ?? new Date();
  let sharedMessageId: string | null = null;
  const base = now.getTime();
  const delivered = await getAiPrisma().$transaction(async tx => {
    const client = tx;
    // Lock order: the session row (as app.empathy_set_status), the offer, the attempt.
    const [sessionRow] = await tx.$queryRaw<Array<{ id: string }>>`SELECT s.id FROM session s
      WHERE s.id = (SELECT a.session_id FROM empathy_attempt a WHERE a.id = ${opts.attemptId}::uuid)
      FOR NO KEY UPDATE`;
    const [offerRow] = await tx.$queryRaw<Array<{ delivery_status: string }>>`
      SELECT delivery_status::text AS delivery_status FROM context_share_offer WHERE id = ${opts.offerId}::uuid FOR UPDATE`;
    if (!offerRow || offerRow.delivery_status !== 'PENDING') return false;
    if (opts.author.mainConversationId) {
      const delivered = await deliverMessage({
        toConversationId: opts.author.mainConversationId,
        sessionId: opts.sessionId,
        fromUserId: opts.subject.userId,
        kind: 'SHARED_CONTEXT',
        content: opts.sharedContent,
        createdAt: new Date(base),
        client,
      });
      sharedMessageId = delivered.id;
      await createFacilitatorMessage({
        conversationId: opts.author.mainConversationId,
        content: opts.reflectionMessage,
        createdAt: new Date(base + 100),
        client,
      });
    }
    if (opts.subject.mainConversationId) {
      await createFacilitatorMessage({
        conversationId: opts.subject.mainConversationId,
        content: opts.subjectAckMessage,
        createdAt: new Date(base + 200),
        client,
      });
    }
    await tx.$executeRaw`UPDATE context_share_offer SET delivery_status = 'DELIVERED', delivered_at = ${now}
      WHERE id = ${opts.offerId}::uuid`;
    // Share moment (writer-principal rule): the offer's shared_content and its
    // SHARED_CONTEXT copy become the author's to read. W13 re-encrypts here.
    await reencryptForSession(
      {
        moment: 'share-offer-delivery',
        sessionId: sessionRow?.id ?? null,
        rows: [
          { table: 'context_share_offer', id: opts.offerId },
          ...(sharedMessageId ? [{ table: 'message', id: sharedMessageId }] : []),
        ],
      },
      tx,
    );
    // The author's round → REFINING (CONTEXT_SHARED); a VALIDATED round keeps its terminal status.
    const [attemptRow] = await tx.$queryRaw<Array<{ status: string }>>`
      SELECT status::text AS status FROM empathy_attempt WHERE id = ${opts.attemptId}::uuid FOR NO KEY UPDATE`;
    if (attemptRow && canTransition(attemptRow.status, 'CONTEXT_SHARED')) {
      await tx.$queryRaw`SELECT app.empathy_set_status(${opts.attemptId}::uuid, 'REFINING'::empathy_status, NULL::text)`;
    }
    return true;
  });
  return { sharedMessageId, delivered };
}

// ============================================================================
// Get Shared Context for Guesser
// ============================================================================

/**
 * The newest context delivered to the guesser (SHARED_CONTEXT or
 * VALIDATION_FEEDBACK in their own conversation). The offer itself is the
 * subject's and is not read.
 */
export async function getSharedContextForGuesser(
  sessionId: string,
  guesserId: string,
): Promise<{ hasSharedContext: boolean; content: string | null; sharedAt: string | null }> {
  const parties = await sessionParties(sessionId);
  const me = partyOf(parties, { userId: guesserId });
  if (!me?.mainConversationId) return { hasSharedContext: false, content: null, sharedAt: null };
  const contextMessage = await prisma.message.findFirst({
    where: { conversationId: me.mainConversationId, kind: { in: ['SHARED_CONTEXT', 'VALIDATION_FEEDBACK'] } },
    orderBy: { seq: 'desc' },
    select: { content: true, createdAt: true },
  });
  if (!contextMessage) return { hasSharedContext: false, content: null, sharedAt: null };
  return { hasSharedContext: true, content: contextMessage.content, sharedAt: contextMessage.createdAt.toISOString() };
}

// ============================================================================
// Get Shared Content Delivery Status
// ============================================================================

/**
 * The delivery status of what the subject shared: 'delivered' once the AI
 * delivered it, 'seen' once the recipient's chat showed the frame (work-2doq).
 */
export async function getSharedContentDeliveryStatus(
  sessionId: string,
  subjectId: string,
): Promise<{
  hasSharedContent: boolean;
  deliveryStatus: 'pending' | 'delivered' | 'seen' | null;
  sharedAt: string | null;
  sharedContent: string | null;
}> {
  const parties = await sessionParties(sessionId);
  const me = partyOf(parties, { userId: subjectId });
  if (!me) return { hasSharedContent: false, deliveryStatus: null, sharedAt: null, sharedContent: null };
  const offer = await withOneAttemptMeta(
    await prisma.contextShareOffer.findFirst({
      where: { sessionId, subjectUserId: me.userId, status: 'ACCEPTED' },
      orderBy: { sharedAt: 'desc' },
    }),
  );
  if (!offer || !offer.sharedContent || !offer.sharedAt) {
    return { hasSharedContent: false, deliveryStatus: null, sharedAt: null, sharedContent: null };
  }
  // The recipient's shared-frame viewed instant (an instant, never content — as
  // TS-9's presence read), written when their chat showed the frame
  // (services/shared-context-view.ts). Seen only once the offer was delivered
  // and the instant reaches the delivery: a view of an older frame in the
  // window between consent and delivery must not mark the newer share seen.
  // The author's read state is theirs under RLS (work-k5fk.10.7): the instant comes through
  // app.participant_presence (behind v_participant), a participant of the session's read.
  const [presence] = await prisma.$queryRaw<Array<{ last_viewed_share_tab_at: Date | null }>>`
    SELECT last_viewed_share_tab_at FROM app.participant_presence(${sessionId}::uuid, ${offer.attempt.authorUserId}::uuid)`;
  const readState = presence ? { lastViewedShareTabAt: presence.last_viewed_share_tab_at } : null;
  const deliveredAt = offer.deliveryStatus === 'PENDING' ? null : (offer.deliveredAt ?? offer.sharedAt);
  const seen = !!deliveredAt && !!readState?.lastViewedShareTabAt && readState.lastViewedShareTabAt >= deliveredAt;
  return {
    hasSharedContent: true,
    deliveryStatus: seen ? 'seen' : 'delivered',
    sharedAt: offer.sharedAt.toISOString(),
    sharedContent: offer.sharedContent,
  };
}

// ============================================================================
// Generate Share Offer
// ============================================================================

/**
 * The share-offer fallback for a subject with an analysed direction about
 * them and no offer yet: crafts one and writes it OFFERED (AI).
 */
export async function generateShareOffer(
  sessionId: string,
  subjectId: string,
): Promise<{ offerMessage: string; suggestedContent: string; suggestedReason: string; gapDescription: string } | null> {
  // Analysis path: the AI reads (Ruling R35) — the result and its attempt's
  // status are the reconciler's inputs, not the subject's app-side reads.
  const parties = await sessionParties(sessionId, getAiPrisma());
  const me = partyOf(parties, { userId: subjectId });
  if (!me) return null;

  const result = await getAiPrisma().reconcilerResult.findFirst({
    where: {
      sessionId,
      subjectUserId: me.userId,
      supersededAt: null,
      attempt: { status: { notIn: ['SUPERSEDED'] } },
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      attemptId: true,
      gapSummary: true,
      mostImportantGap: true,
      shareOffers: { select: { id: true } },
      attempt: { select: { authorUserId: true } },
    },
  });
  if (!result) return null;
  if (result.shareOffers.length > 0) return null;

  const author = partyOf(parties, { userId: result.attempt.authorUserId });
  if (!author) return null;
  if (await hasContextAlreadyBeenShared(sessionId, author.userId, me.userId)) {
    logger.info('generateShareOffer: context already shared, skipping redundant suggestion', { sessionId });
    return null;
  }

  const witnessingContent = await getWitnessingContent(sessionId, me.userId);
  const partnerName = promptName(author.name, 'your partner');
  const userName = promptName(me.name, 'you');
  const shareOfferContext: ShareOfferContext = {
    userName,
    partnerName,
    gapSummary: result.gapSummary,
    mostImportantGap: result.mostImportantGap || result.gapSummary,
  };

  const [offerResult, suggestionResult] = await Promise.all([
    getSonnetJson<ShareOfferMessage>({
      systemPrompt: buildShareOfferPrompt(shareOfferContext),
      messages: [{ role: 'user', content: 'Generate the share offer message.' }],
      maxTokens: 512,
      sessionId,
      operation: 'reconciler-share-offer',
    }),
    getSonnetJson<{ suggestedContent: string; reason: string }>({
      systemPrompt: `You are helping ${userName} express their feelings to ${partnerName} in a way that builds understanding.

${partnerName} tried to understand ${userName}'s experience but missed some important aspects:
- Gap summary: ${result.gapSummary}
${result.mostImportantGap ? `- Most important gap: ${result.mostImportantGap}` : ''}

Here is what ${userName} actually shared about their experience:
---
${witnessingContent.userMessages}
---

Your job is to CRAFT a feelings-focused message that ${userName} would say directly TO ${partnerName}. This is NOT about extracting quotes - you must transform their raw expression into something that:

1. FOCUSES ON FEELINGS AND NEEDS
   - Transform complaints into expressions of underlying feelings
   - Example: "They never listen!" -> "I feel unheard when I share something important and don't get a response"
   - Example: "They're so controlling!" -> "I feel anxious when decisions are made without including me"

2. USES SIMPLE, CONVERSATIONAL LANGUAGE
   - No psychology jargon or "NVC speak"
   - Write like a wise friend would talk, not a textbook
   - Keep it natural and genuine

3. REMOVES ATTACKING OR BLAMING LANGUAGE
   - No "you always" or "you never" accusations
   - No character judgments about ${partnerName}
   - Focus on ${userName}'s internal experience, not ${partnerName}'s behavior

4. STAYS TRUE TO WHAT THEY SHARED
   - Draw from their actual content (don't invent new feelings)
   - But express it in a way that invites understanding rather than defensiveness

5. IS BRIEF AND FOCUSED
   - 1-3 sentences maximum
   - Address the most important gap in understanding

6. PRESERVES ACCOUNTABILITY AND SAFETY
   - If anger, temper, volatility, escalation, or loss of control is part of the conflict, never imply ${userName} cannot control themselves
   - Do not ask ${partnerName} to accept unsafe behavior or minimize harm
   - It is okay to name defensiveness or anger, but pair it with ownership (for example: "my anger is still mine to handle")
   - Recognition needs must never override ${partnerName}'s need for safety or boundaries

IMPORTANT GUIDELINES:
- Never start with confrontational phrases like "Look," or "Listen,"
- Never include accusations or blame
- The goal is to help ${partnerName} understand, not to convince them they're wrong

Respond in JSON:
\`\`\`json
{
  "suggestedContent": "The feelings-focused message",
  "reason": "Brief explanation of why this helps bridge the gap"
}
\`\`\``,
      messages: [{ role: 'user', content: 'Craft a feelings-focused share suggestion.' }],
      maxTokens: 512,
      sessionId,
      operation: 'reconciler-share-suggestion-craft',
    }),
  ]);

  if (!offerResult || !suggestionResult) {
    logger.warn('Failed to generate share offer or suggestion');
    return null;
  }

  const offerMessage = cleanVisibleAIText(offerResult.message);
  const suggestedContent = cleanVisibleAIText(suggestionResult.suggestedContent);
  const suggestedReason = cleanVisibleAIText(suggestionResult.reason);

  await insertOffer({
    attemptId: result.attemptId,
    resultId: result.id,
    sessionId,
    subjectUserId: me.userId,
    status: 'OFFERED',
    offerMessage,
    suggestedContent,
    suggestedReason,
  });

  return {
    offerMessage,
    suggestedContent,
    suggestedReason,
    gapDescription: result.mostImportantGap || result.gapSummary,
  };
}
