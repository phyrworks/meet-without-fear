/**
 * Stage 4 Sub-chat service (Phase 3 — infrastructure).
 *
 * An ephemeral, anchor-scoped chat surface for three Stage 4 moments:
 *   - NEEDS_BRAINSTORM    (anchor = an open shared need, need_share id)
 *   - PROPOSAL_REFINEMENT (anchor = proposal)
 *   - NO_OVERLAP          (no anchor — inventory at large)
 *
 * The AI receives the full main-chat conversation history as part of its
 * system prompt; the user sees only sub-chat-scoped messages.
 *
 * Persona prompts are deliberately minimal placeholders for Phase 3.
 * Phase 6 tunes them to match the gold rubric.
 */

import {
  MessageRole as SharedMessageRole,
  Stage4ProposalDraft,
  Stage4SubChatAnchor,
  Stage4SubChatDTO,
  Stage4SubChatMessageDTO,
  Stage4SubChatStatus,
  formatMessageId,
} from '@meet-without-fear/shared';
import type { Prisma } from '../generated/prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { getCompletion } from '../lib/bedrock';
import { needsBrainstormPersona, noOverlapPersona, proposalRefinementPersona } from './stage4-prompts';
import { createFacilitatorMessage, createParticipantMessage } from './message-store';
import { PARTNER_CONTENT_RULE, promptText } from './input-sanitizer';
import { isFromPartner, toModelTurn } from './model-history';
import { resolveParticipant, type Seat } from './participant-resolver';
import {
  loadProposals,
  proposalEditableBy,
  loadStage4Needs,
  loadVisibleChoices,
  resolveNeedLabels,
  setProposalNeeds,
  substanceEdit,
  type ProposalRow,
} from './stage4-store';

const MAIN_CHAT_HISTORY_LIMIT = 60;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Stage4SubChatRecord {
  id: string;
  sessionId: string;
  userId: string;
  anchorKind: Stage4SubChatAnchor;
  anchorId: string | null;
  status: Stage4SubChatStatus;
  createdAt: Date;
  resolvedAt: Date | null;
  messages: Array<{
    id: string;
    role: SharedMessageRole;
    content: string;
    createdAt: Date;
  }>;
}

// ---------------------------------------------------------------------------
// Mappers
// ---------------------------------------------------------------------------

export function toSubChatDTO(record: Stage4SubChatRecord): Stage4SubChatDTO {
  const refinementAnchorId = record.anchorKind === Stage4SubChatAnchor.PROPOSAL_REFINEMENT ? record.anchorId : null;
  return {
    id: record.id,
    sessionId: record.sessionId,
    userId: record.userId,
    anchorKind: record.anchorKind,
    anchorId: record.anchorId,
    status: record.status,
    createdAt: record.createdAt.toISOString(),
    resolvedAt: record.resolvedAt ? record.resolvedAt.toISOString() : null,
    messages: record.messages.map(m => toMessageDTO(m, refinementAnchorId)),
  };
}

/**
 * AI messages may end with a structured proposal block:
 *   <<<PROPOSAL>>>{"description":"..."}<<<END>>>
 * We strip that block from the user-facing text and expose it as a structured
 * candidate so the UI can render a single "Use this version" affordance.
 * The block is the only sanctioned way for the AI to commit a proposal — see
 * the persona prompts in stage4-prompts.ts.
 */
const PROPOSAL_BLOCK_RE = /<<<PROPOSAL>>>([\s\S]*?)<<<END>>>\s*$/;

function extractCandidate(content: string): {
  content: string;
  candidate: Stage4ProposalDraft | null;
} {
  const match = content.match(PROPOSAL_BLOCK_RE);
  if (!match) return { content, candidate: null };
  const stripped = content.slice(0, match.index).trimEnd();
  try {
    const parsed = JSON.parse(match[1].trim()) as Partial<Stage4ProposalDraft>;
    const description = typeof parsed.description === 'string' ? parsed.description.trim() : '';
    if (!description) return { content: stripped, candidate: null };
    return {
      content: stripped,
      candidate: {
        description,
        duration: parsed.duration ?? null,
        measureOfSuccess: parsed.measureOfSuccess ?? null,
      },
    };
  } catch {
    return { content: stripped, candidate: null };
  }
}

function toMessageDTO(
  m: {
    id: string;
    role: SharedMessageRole;
    content: string;
    createdAt: Date;
  },
  refinementProposalId: string | null,
): Stage4SubChatMessageDTO {
  if (m.role !== SharedMessageRole.AI) {
    return {
      id: m.id,
      role: m.role,
      content: m.content,
      createdAt: m.createdAt.toISOString(),
      candidate: null,
    };
  }
  const { content, candidate } = extractCandidate(m.content);
  return {
    id: m.id,
    role: m.role,
    content,
    createdAt: m.createdAt.toISOString(),
    candidate: candidate
      ? { ...candidate, ...(refinementProposalId ? { proposalId: refinementProposalId } : {}) }
      : null,
  };
}
// ---------------------------------------------------------------------------
// Storage (TS-11): a sub-chat is a SUBCHAT `conversation` of the participant
// (anchor_kind; anchor_proposal_id for PROPOSAL_REFINEMENT), its messages are
// `message` rows — the user's turn on the app connection, the AI's on the job
// connection. A NEEDS_BRAINSTORM anchor (a shared need's id) has no column on
// `conversation`: it rides on the user's messages as `refining_need_id`
// (FK need; a need_share id is its need's id), so an anchored sub-chat with
// no message yet reports `anchorId: null` until its first message.
// ---------------------------------------------------------------------------

type SubchatConversation = {
  id: string;
  /** The owner's seat (the conversation's own columns). */
  sessionId: string;
  userId: string;
  anchorKind: Stage4SubChatAnchor | null;
  anchorProposalId: string | null;
  status: 'ACTIVE' | 'RESOLVED';
  resolvedAt: Date | null;
  createdAt: Date;
  participant: { sessionId: string; userId: string | null };
  messages: Array<{
    conversationId: string;
    seq: number;
    role: string;
    content: string;
    createdAt: Date;
    refiningNeedId: string | null;
  }>;
};

const SUBCHAT_SELECT = {
  id: true,
  sessionId: true,
  userId: true,
  anchorKind: true,
  anchorProposalId: true,
  status: true,
  resolvedAt: true,
  createdAt: true,
  participant: { select: { sessionId: true, userId: true } },
  messages: {
    orderBy: { seq: 'asc' },
    select: { conversationId: true, seq: true, role: true, content: true, createdAt: true, refiningNeedId: true },
  },
} satisfies Prisma.ConversationSelect;

function toRecord(c: SubchatConversation): Stage4SubChatRecord {
  const anchorKind = (c.anchorKind ?? Stage4SubChatAnchor.NO_OVERLAP) as Stage4SubChatAnchor;
  const anchorId =
    anchorKind === Stage4SubChatAnchor.PROPOSAL_REFINEMENT
      ? c.anchorProposalId
      : anchorKind === Stage4SubChatAnchor.NEEDS_BRAINSTORM
        ? (c.messages.find(m => m.refiningNeedId)?.refiningNeedId ?? null)
        : null;
  return {
    id: c.id,
    sessionId: c.participant.sessionId,
    userId: c.participant.userId ?? '',
    anchorKind,
    anchorId,
    status: c.status as Stage4SubChatStatus,
    createdAt: c.createdAt,
    resolvedAt: c.resolvedAt,
    messages: c.messages.map(m => ({
      id: formatMessageId(m.conversationId, m.seq),
      role: (m.role === 'AI' ? SharedMessageRole.AI : SharedMessageRole.USER) as SharedMessageRole,
      content: m.content,
      createdAt: m.createdAt,
    })),
  };
}

export interface OpenSubChatInput {
  sessionId: string;
  userId: string;
  anchorKind: Stage4SubChatAnchor;
  anchorId?: string | null;
}

/**
 * Returns the existing ACTIVE sub-chat for (participant, anchorKind, anchor)
 * if one exists; otherwise creates a new one.
 */
export async function openOrGetActiveSubChat(input: OpenSubChatInput): Promise<Stage4SubChatRecord> {
  const participant = await resolveParticipant(input.sessionId, input.userId);
  if (!participant) throw new SubChatNotFoundError();
  const anchorId = input.anchorId ?? null;
  const active = (await prisma.conversation.findMany({
    where: {
      sessionId: participant.sessionId,
      userId: participant.userId,
      kind: 'SUBCHAT',
      status: 'ACTIVE',
      anchorKind: input.anchorKind,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: SUBCHAT_SELECT,
  })) as unknown as SubchatConversation[];
  const match = active.find(c => {
    if (input.anchorKind === Stage4SubChatAnchor.PROPOSAL_REFINEMENT) return c.anchorProposalId === anchorId;
    if (input.anchorKind === Stage4SubChatAnchor.NEEDS_BRAINSTORM) {
      const anchored = c.messages.find(m => m.refiningNeedId)?.refiningNeedId ?? null;
      return anchored === anchorId || (anchored === null && c.messages.length === 0);
    }
    return true;
  });
  if (match) return toRecord(match);

  // The anchor must be something this participant may see: a shared need of
  // the session (NEEDS_BRAINSTORM) or a visible proposal (PROPOSAL_REFINEMENT).
  const anchorNeed =
    input.anchorKind === Stage4SubChatAnchor.NEEDS_BRAINSTORM && anchorId
      ? (await loadStage4Needs(input.sessionId, participant)).find(n => n.id === anchorId)
      : undefined;
  if (input.anchorKind === Stage4SubChatAnchor.NEEDS_BRAINSTORM && anchorId && !anchorNeed)
    throw new SubChatNotFoundError();
  if (input.anchorKind === Stage4SubChatAnchor.PROPOSAL_REFINEMENT && anchorId) {
    const visible = (await loadProposals(input.sessionId, participant)).some(p => p.id === anchorId);
    if (!visible) throw new SubChatNotFoundError();
  }

  const created = (await prisma.conversation.create({
    data: {
      sessionId: input.sessionId,
      userId: input.userId,
      kind: 'SUBCHAT',
      anchorKind: input.anchorKind,
      anchorProposalId: input.anchorKind === Stage4SubChatAnchor.PROPOSAL_REFINEMENT ? anchorId : null,
      status: 'ACTIVE',
    },
    select: SUBCHAT_SELECT,
  })) as unknown as SubchatConversation;
  // Fix round 1 (Important 4): `conversation` has no column for a need anchor,
  // so the NEEDS_BRAINSTORM anchor is persisted AT OPEN as the sub-chat's
  // opening facilitator line, whose `refining_need_id` is the shared need (a
  // need_share id is its need's id). The need is named as this participant
  // names it (their own label, or the partner's shared text).
  if (anchorNeed) {
    await createFacilitatorMessage({
      conversationId: created.id,
      content: `Let's look for small, concrete ways to honor this need: ${anchorNeed.label}. What comes to mind?`,
      refiningNeedId: anchorNeed.id,
    });
    const reread = await loadSubChat(created.id);
    if (reread) return toRecord(reread);
  }
  return toRecord(created);
}

async function loadSubChat(subChatId: string): Promise<SubchatConversation | null> {
  return (await prisma.conversation.findFirst({
    where: { id: subChatId, kind: 'SUBCHAT' },
    select: SUBCHAT_SELECT,
  })) as unknown as SubchatConversation | null;
}

export async function getSubChatById(subChatId: string): Promise<Stage4SubChatRecord | null> {
  const c = await loadSubChat(subChatId);
  return c ? toRecord(c) : null;
}

// ---------------------------------------------------------------------------
// Prompt construction
// ---------------------------------------------------------------------------

function personaFor(anchor: AnchorContext): string {
  switch (anchor.anchorKind) {
    case Stage4SubChatAnchor.NEEDS_BRAINSTORM:
      return needsBrainstormPersona(anchor.needLabel, anchor.fromPartner);
    case Stage4SubChatAnchor.PROPOSAL_REFINEMENT:
      return proposalRefinementPersona(anchor.proposalDescription, anchor.fromPartner);
    case Stage4SubChatAnchor.NO_OVERLAP:
      return noOverlapPersona();
  }
}

function anchorText(text: string | null | undefined, fromPartner: boolean | undefined, kind: 'need' | 'proposal') {
  return text ? promptText(text, !!fromPartner, kind, { inline: true }) : '(unknown)';
}

export interface AnchorContext {
  anchorKind: Stage4SubChatAnchor;
  needLabel?: string | null;
  proposalDescription?: string | null;
  /** The anchor's text is the partner's (their need, or a proposal the participant did not write): quoted (AI-3). */
  fromPartner?: boolean;
}

/**
 * The anchor as the participant may name it: a shared need by their own
 * label (their need) or its shared text (the partner's) — never the
 * partner's private label; a proposal by its description.
 */
export async function loadAnchorContext(
  sessionId: string,
  anchorKind: Stage4SubChatAnchor,
  anchorId: string | null,
  viewer?: Seat,
): Promise<AnchorContext> {
  if (anchorKind === Stage4SubChatAnchor.NEEDS_BRAINSTORM && anchorId) {
    const needs = viewer ? await loadStage4Needs(sessionId, viewer) : [];
    const need = needs.find(n => n.id === anchorId);
    return { anchorKind, needLabel: need?.label ?? null, fromPartner: !!need && need.ownerUserId !== viewer?.userId };
  }
  if (anchorKind === Stage4SubChatAnchor.PROPOSAL_REFINEMENT && anchorId) {
    // Only a proposal the participant may see (spec §1.4 proposal RLS arm).
    const proposal = viewer ? (await loadProposals(sessionId, viewer)).find(p => p.id === anchorId) : undefined;
    return {
      anchorKind,
      proposalDescription: proposal?.description ?? null,
      fromPartner: !!proposal && proposal.createdByUserId !== viewer?.userId,
    };
  }
  return { anchorKind };
}

interface PromptBuildInput {
  sessionId: string;
  userId: string;
  anchor: AnchorContext;
  anchorId: string | null;
}

interface BuiltPrompt {
  systemPrompt: string;
  mainChatTranscript: string;
}

/**
 * The system prompt: persona, anchor, the participant's own MAIN-chat history
 * and the Stage 4 inventory with the stances the participant may see (their
 * own; the partner's only once the partner has shared — the proposal_choice
 * rule; the old prompt showed the partner's unshared stances).
 */
export async function buildSystemPrompt(input: PromptBuildInput): Promise<BuiltPrompt> {
  const { sessionId, userId, anchor, anchorId } = input;
  const participant = await resolveParticipant(sessionId, userId);
  const persona = personaFor(anchor);

  const anchorBlock =
    anchor.anchorKind === Stage4SubChatAnchor.NEEDS_BRAINSTORM
      ? `Anchor — open need: ${anchorText(anchor.needLabel, anchor.fromPartner, 'need')} (id: ${anchorId ?? 'none'})`
      : anchor.anchorKind === Stage4SubChatAnchor.PROPOSAL_REFINEMENT
        ? `Anchor — proposal under refinement: ${anchorText(anchor.proposalDescription, anchor.fromPartner, 'proposal')} (id: ${anchorId ?? 'none'})`
        : `Anchor — no-overlap: the inventory at large.`;

  const [conversationMessages, proposals, choices] = participant
    ? await Promise.all([
        participant.mainConversationId
          ? prisma.message.findMany({
              where: { conversationId: participant.mainConversationId },
              orderBy: { seq: 'asc' },
              take: MAIN_CHAT_HISTORY_LIMIT,
              select: { role: true, kind: true, senderUserId: true, content: true },
            })
          : Promise.resolve([] as Array<{ role: string; kind: string; senderUserId: string | null; content: string }>),
        loadProposals(sessionId, participant),
        loadVisibleChoices(sessionId, participant),
      ])
    : [[], [], []];

  // An item the partner delivered into the main chat is theirs, not the user's: labelled and quoted (AI-3).
  const mainChatTranscript = conversationMessages
    .map(m => {
      if (participant && isFromPartner(m, participant.userId)) {
        return `PARTNER: ${toModelTurn(m, participant.userId).content}`;
      }
      return `${m.role === 'USER' ? 'USER' : 'AI'}: ${m.content}`;
    })
    .join('\n\n');

  const active = proposals.filter(p => p.status === 'ACTIVE');
  const inventoryBlock = active.length
    ? active
        .map(p => {
          const stances = choices
            .filter(s => s.proposalId === p.id)
            .map(s => `${s.userId === participant?.userId ? 'self' : 'partner'}=${s.decision}`)
            .join(', ');
          // A draft is the participant's alone until they share it (H3): the partner has not seen it.
          const whose = p.createdByUserId === participant?.userId ? 'mine' : 'partner';
          const visibility = p.sharedAt !== null ? 'shared' : 'draft';
          const description = promptText(p.description, whose === 'partner', 'proposal', { inline: true });
          return `- [${p.kind}, ${whose}, ${visibility}] ${description}${stances ? ` (stances: ${stances})` : ''}`;
        })
        .join('\n')
    : '(empty)';

  const systemPrompt =
    `${persona}\n\n` +
    `${anchorBlock}\n\n` +
    `--- MAIN CHAT HISTORY ---\n${mainChatTranscript || '(no main-chat history yet)'}\n\n` +
    `--- STAGE 4 STATE ---\n${inventoryBlock}\n\n` +
    `--- INSTRUCTIONS ---\n` +
    `${PARTNER_CONTENT_RULE}\n` +
    `Keep replies short, concrete, and scoped to the anchor. The user cannot type proposal text directly — they describe what should change, and you propose a concrete version. When you have a candidate proposal the user can choose to accept, end your message with a single structured block on its own line, exactly:\n` +
    `<<<PROPOSAL>>>{"description":"<full proposal text in one sentence>"}<<<END>>>\n` +
    `Rules for the block:\n` +
    `- Emit it only when you are offering a concrete candidate (one per turn, never multiple).\n` +
    `- Do not emit it when you're still asking what to change, or when the user has already agreed and there's nothing new to propose.\n` +
    `- The description is the full proposal text; everything before the block is conversational. Do not refer to the block in the conversational text — the UI renders the candidate as a separate card with a "Use this version" action.\n` +
    `- Use plain JSON, no markdown fences, no trailing commentary after <<<END>>>.\n` +
    `A new proposal the user accepts becomes their private draft: their partner sees nothing until the user taps Share. Never say or imply the partner has seen a draft. An update the user accepts to a proposal marked "shared" reaches the partner at once, and both choose on it again.\n` +
    `Do not invent stances on the user's behalf.`;

  return { systemPrompt, mainChatTranscript };
}

// ---------------------------------------------------------------------------
// Send message
// ---------------------------------------------------------------------------

export interface SendMessageInput {
  subChatId: string;
  userId: string;
  content: string;
  /** The NEEDS_BRAINSTORM anchor, when the client opened the sub-chat with one (first message remembers it). */
  anchorId?: string | null;
}

export async function appendUserMessageAndRespond(input: SendMessageInput): Promise<Stage4SubChatRecord> {
  const subChat = await loadSubChat(input.subChatId);
  if (!subChat) throw new SubChatNotFoundError();
  if (subChat.participant.userId !== input.userId) throw new SubChatForbiddenError();
  if (subChat.status !== 'ACTIVE') throw new SubChatResolvedError();
  const record = toRecord(subChat);
  const anchorId = record.anchorId ?? input.anchorId ?? null;

  await createParticipantMessage({
    conversationId: subChat.id,
    seat: { sessionId: subChat.sessionId, userId: subChat.userId },
    content: input.content,
    refiningNeedId: record.anchorKind === Stage4SubChatAnchor.NEEDS_BRAINSTORM ? anchorId : null,
  });

  const anchor = await loadAnchorContext(record.sessionId, record.anchorKind, anchorId, {
    sessionId: subChat.sessionId,
    userId: subChat.userId,
  });
  const { systemPrompt } = await buildSystemPrompt({
    sessionId: record.sessionId,
    userId: input.userId,
    anchor,
    anchorId,
  });

  const llmMessages = [
    ...record.messages.map(m => ({
      role: (m.role === SharedMessageRole.AI ? 'assistant' : 'user') as 'user' | 'assistant',
      content: m.content,
    })),
    { role: 'user' as const, content: input.content },
  ];

  let aiText: string | null = null;
  try {
    aiText = await getCompletion({
      systemPrompt,
      messages: llmMessages,
      maxTokens: 768,
      operation: `stage4-subchat-${record.anchorKind}`,
      sessionId: record.sessionId,
      turnId: `stage4-subchat-${subChat.id}-${Date.now()}`,
    });
  } catch (err) {
    logger.error('[stage4-subchat] LLM error', err);
  }

  const fallback = 'I had trouble responding just now. Could you try saying that again?';
  await createFacilitatorMessage({
    conversationId: subChat.id,
    content: aiText && aiText.trim().length ? aiText : fallback,
  });

  const refreshed = await getSubChatById(subChat.id);
  if (!refreshed) throw new SubChatNotFoundError();
  return refreshed;
}

// ---------------------------------------------------------------------------
// Resolve
// ---------------------------------------------------------------------------

export interface ResolveInput {
  subChatId: string;
  userId: string;
  acceptedProposals?: Stage4ProposalDraft[];
  updatedProposals?: Stage4ProposalDraft[];
}

export interface ResolveResult {
  subChat: Stage4SubChatRecord;
  createdProposalIds: string[];
  updatedProposalIds: string[];
  /**
   * Of updatedProposalIds, those whose substance changed — sent back to "needs agreement" (work-k5fk.39) — and that the
   * co-participants see (shared by its creator): what the partner may be told about.
   */
  substanceEditedProposalIds: string[];
  /**
   * Something the partner can see changed: a shared proposal updated (F10). A proposal the sub-chat creates is the
   * participant's private draft (owner decision Q1), so creating one is never the partner's to know of.
   */
  partnerVisibleChange: boolean;
}

export async function resolveSubChat(input: ResolveInput): Promise<ResolveResult> {
  const subChat = await loadSubChat(input.subChatId);
  if (!subChat) throw new SubChatNotFoundError();
  if (subChat.participant.userId !== input.userId) throw new SubChatForbiddenError();
  const record = toRecord(subChat);
  if (subChat.status !== 'ACTIVE') {
    // Idempotent: already resolved — return current state.
    return {
      subChat: record,
      createdProposalIds: [],
      updatedProposalIds: [],
      substanceEditedProposalIds: [],
      partnerVisibleChange: false,
    };
  }

  const accepted = input.acceptedProposals ?? [];
  const updated = input.updatedProposals ?? [];
  const createdIds: string[] = [];
  const updatedIds: string[] = [];
  const sessionId = record.sessionId;
  const me: Seat = { sessionId: subChat.sessionId, userId: subChat.userId };
  // NEEDS_BRAINSTORM: the anchored shared need is linked to every accepted proposal.
  const anchorNeedId = record.anchorKind === Stage4SubChatAnchor.NEEDS_BRAINSTORM ? record.anchorId : null;

  // Creator-only until shared (work-k5fk.10.10, H3): of the ids in the request, only proposals the participant may
  // change — their own, or a SHARED_PROPOSAL its creator shared (owner decision Q2: either refines a shared proposal
  // here) — and never a converted one (the proposal app_update policy's rule; anything else is skipped, never sent to
  // the database). Never a partner's proposal its creator removed (review R1-9c): it would come back, at its
  // creator's restore, with words they never saw. Read once, before the transaction: the write re-checks what can
  // move meanwhile (a removal, R2-4; a share, R2-5).
  const editable = new Map<string, ProposalRow>(
    (await loadProposals(sessionId, me))
      .filter(
        p =>
          p.status !== 'CONVERTED_TO_AGREEMENT' &&
          proposalEditableBy(p, me) &&
          (p.status !== 'REMOVED' || p.createdByUserId === me.userId),
      )
      .map(p => [p.id, p]),
  );
  const substanceEditedIds: string[] = [];
  // Updated proposals the co-participants see (F10): the partner is told only of changes they can see.
  const partnerSeenUpdatedIds: string[] = [];
  await prisma.$transaction(async tx => {
    for (const draft of accepted) {
      const created = await tx.proposal.create({
        data: {
          sessionId,
          createdByUserId: input.userId,
          description: draft.description,
          duration: draft.duration ?? null,
          measureOfSuccess: draft.measureOfSuccess ?? null,
          kind: 'SHARED_PROPOSAL',
          status: 'ACTIVE',
          // "Use this version" makes a private draft (owner decision Q1, H3): the participant shares it from its card.
          source: 'AI_SUBCHAT',
        },
        select: { id: true },
      });
      createdIds.push(created.id);
      // A new draft, unshared until its card's Share: its creator links it (review R2-5: inside the transaction, so a
      // failed link rolls the resolve back instead of leaving it half written).
      const { needIds, unresolved } = await resolveNeedLabels(sessionId, me, draft.needsAddressed);
      await setProposalNeeds(tx, created.id, [...needIds, ...(anchorNeedId ? [anchorNeedId] : [])], unresolved);
    }

    for (const draft of updated) {
      if (!draft.proposalId) continue;
      const target = editable.get(draft.proposalId);
      // Only a proposal of this session the participant may change.
      if (!target) {
        logger.warn('[stage4-subchat] resolve skipped a proposal the participant may not change');
        continue;
      }
      const mine = target.createdByUserId === me.userId;
      // Only the text that changes (work-k5fk.39): a rewrite of the substance sends the proposal back to "needs
      // agreement" — every participant's current choice on it is replaced (T-proposal-substance-edit).
      const substance = substanceEdit(target, {
        description: draft.description,
        duration: draft.duration ?? undefined,
        measureOfSuccess: draft.measureOfSuccess ?? undefined,
      });
      // A partner's refinement only while its creator has not removed it (review R2-4): they may remove it after the
      // read above, and the proposal app_update policy refuses a partner's write to a removed proposal. Zero rows is
      // a clean skip, never a database error.
      const { count } = await tx.proposal.updateMany({
        where: { id: draft.proposalId, ...(mine ? {} : { status: { not: 'REMOVED' as const } }) },
        data: substance,
      });
      if (count !== 1) {
        logger.warn('[stage4-subchat] resolve skipped a proposal removed since it was read');
        continue;
      }
      // Whether it is shared NOW (review R2-5), not when it was read: the update holds the row's lock to the commit
      // and app.proposal_share locks it too (FOR NO KEY UPDATE), so this is the share the edit lands on.
      const { sharedAt } = await tx.proposal.findUniqueOrThrow({
        where: { id: draft.proposalId },
        select: { sharedAt: true },
      });
      updatedIds.push(draft.proposalId);
      // Seen by the partner only once its creator shared it (either kind, H3).
      if (sharedAt !== null) partnerSeenUpdatedIds.push(draft.proposalId);
      if (Object.keys(substance).length > 0 && sharedAt !== null) substanceEditedIds.push(draft.proposalId);
      // What a proposal addresses is its creator's to change, and only while it is unshared (review R1-2, option b;
      // R2-1; the proposal_need policies and t_proposal_app_moves hold the same line): links are not substance, so a
      // relink of a shared proposal — by either participant — would re-point it while the other's stance stood. An
      // empty list is no relink (PARD-2, as capture).
      if (mine && sharedAt === null && draft.needsAddressed?.length) {
        const { needIds, unresolved } = await resolveNeedLabels(sessionId, me, draft.needsAddressed);
        await setProposalNeeds(tx, draft.proposalId, needIds, unresolved);
      }
      await tx.proposalRevision.create({
        data: {
          proposalId: draft.proposalId,
          sessionId,

          actorUserId: input.userId,
          action: 'SUBCHAT_REFINED',
          after: {
            description: draft.description,
            duration: draft.duration ?? null,
            measureOfSuccess: draft.measureOfSuccess ?? null,
          },
        },
      });
    }

    await tx.conversation.update({ where: { id: subChat.id }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
  });

  const refreshed = await getSubChatById(subChat.id);
  if (!refreshed) throw new SubChatNotFoundError();
  return {
    subChat: refreshed,
    createdProposalIds: createdIds,
    updatedProposalIds: updatedIds,
    substanceEditedProposalIds: substanceEditedIds,
    // A created proposal is a private draft (Q1): only an update of a shared one is the partner's to see.
    partnerVisibleChange: partnerSeenUpdatedIds.length > 0,
  };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class SubChatNotFoundError extends Error {
  constructor() {
    super('Sub-chat not found');
    this.name = 'SubChatNotFoundError';
  }
}
export class SubChatForbiddenError extends Error {
  constructor() {
    super('Sub-chat belongs to a different user');
    this.name = 'SubChatForbiddenError';
  }
}
export class SubChatResolvedError extends Error {
  constructor() {
    super('Sub-chat is already resolved');
    this.name = 'SubChatResolvedError';
  }
}
