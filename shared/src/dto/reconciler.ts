/**
 * Reconciler DTOs
 *
 * Data Transfer Objects for the Empathy Reconciler system.
 * The reconciler analyzes gaps between what one person guessed about
 * the other's feelings vs. what they actually expressed.
 */

import { z } from 'zod';

// ============================================================================
// Enums and Constants
// ============================================================================

export const GapSeverity = {
  NONE: 'none',
  MINOR: 'minor',
  MODERATE: 'moderate',
  SIGNIFICANT: 'significant',
} as const;

export type GapSeverity = (typeof GapSeverity)[keyof typeof GapSeverity];

export const ReconcilerAction = {
  /** No gaps - proceed to next stage */
  PROCEED: 'PROCEED',
  /** Minor gaps - optionally offer to share more */
  OFFER_OPTIONAL: 'OFFER_OPTIONAL',
  /** Significant gaps - recommend sharing specific information */
  OFFER_SHARING: 'OFFER_SHARING',
} as const;

export type ReconcilerAction = (typeof ReconcilerAction)[keyof typeof ReconcilerAction];

export const ShareOfferStatus = {
  /** Not yet offered */
  NOT_OFFERED: 'NOT_OFFERED',
  /** Offer shown to user */
  OFFERED: 'OFFERED',
  /** User accepted and shared */
  ACCEPTED: 'ACCEPTED',
  /** User declined to share */
  DECLINED: 'DECLINED',
  /** User skipped without responding */
  SKIPPED: 'SKIPPED',
} as const;

export type ShareOfferStatus = (typeof ShareOfferStatus)[keyof typeof ShareOfferStatus];

// ============================================================================
// Reconciler Result Types
// ============================================================================

/**
 * Alignment analysis - what the guesser got right
 */
export const alignmentSchema = z.object({
  /** 0-100 score of how well they understood */
  score: z.number().min(0).max(100),
  /** Human-readable summary */
  summary: z.string(),
  /** List of correctly identified feelings/needs */
  correctlyIdentified: z.array(z.string()),
});

export type Alignment = z.infer<typeof alignmentSchema>;

/**
 * Gap analysis - what was missed or misunderstood
 */
export const gapsSchema = z.object({
  /** Severity of the gap */
  severity: z.enum(['none', 'minor', 'moderate', 'significant']),
  /** Human-readable summary of what was missed */
  summary: z.string(),
  /** List of feelings/needs that were missed */
  missedFeelings: z.array(z.string()),
  /** List of incorrect assumptions made */
  misattributions: z.array(z.string()),
  /** The single most important thing that was missed */
  mostImportantGap: z.string().nullable(),
});

export type Gaps = z.infer<typeof gapsSchema>;

/**
 * Recommendation from the reconciler
 */
export const recommendationSchema = z.object({
  /** What action to take */
  action: z.enum(['PROCEED', 'OFFER_OPTIONAL', 'OFFER_SHARING']),
  /** Why this recommendation was made */
  rationale: z.string(),
  /** Whether sharing would help bridge the gap */
  sharingWouldHelp: z.boolean(),
  /** What specific aspect the subject should consider sharing */
  suggestedShareFocus: z.string().nullable(),
});

export type Recommendation = z.infer<typeof recommendationSchema>;

/**
 * Abstract guidance for refinement (no specific partner content)
 */
export const abstractGuidanceSchema = z.object({
  /** Abstract area hint, e.g., "work and effort" */
  areaHint: z.string().nullable(),
  /** Type of guidance, e.g., "explore_deeper_feelings" */
  guidanceType: z.string().nullable(),
  /** Seed for prompt generation, e.g., "what might be underneath" */
  promptSeed: z.string().nullable(),
});

export type AbstractGuidance = z.infer<typeof abstractGuidanceSchema>;

/**
 * Full reconciler analysis result
 */
export const reconcilerResultSchema = z.object({
  alignment: alignmentSchema,
  gaps: gapsSchema,
  recommendation: recommendationSchema,
  /** Abstract guidance for refinement (does not expose partner's specific content) */
  abstractGuidance: abstractGuidanceSchema.optional(),
});

export type ReconcilerResult = z.infer<typeof reconcilerResultSchema>;

// ============================================================================
// Share Offer Types
// ============================================================================

/**
 * Share offer message from the AI
 */
export const shareOfferMessageSchema = z.object({
  /** The invitation message to the user */
  message: z.string(),
  /** Whether a quote can be extracted */
  canQuote: z.boolean(),
  /** Suggested quote to share */
  suggestedQuote: z.string().nullable(),
});

export type ShareOfferMessage = z.infer<typeof shareOfferMessageSchema>;

// ============================================================================
// API Request/Response Schemas
// ============================================================================

/**
 * Request to run reconciler for a session
 */
export const runReconcilerRequestSchema = z.object({
  /** Run reconciler for specific user only (optional - runs for both if not specified) */
  forUserId: z.string().optional(),
});

export type RunReconcilerRequest = z.infer<typeof runReconcilerRequestSchema>;

/**
 * Response from running reconciler: readiness only. The analysis itself (what the author got right, missed or
 * misattributed) paraphrases an attempt its subject may not have seen yet, so it stays with the reconciler: no
 * response carries it (APIB-1, RLS-1).
 */
export const runReconcilerResponseSchema = z.object({
  sessionId: z.string(),
  /** Whether both users have completed Stage 2 */
  bothCompleted: z.boolean(),
  /** Overall readiness to proceed */
  readyToProceed: z.boolean(),
  /** If not ready, why */
  blockingReason: z.string().nullable(),
});

export type RunReconcilerResponse = z.infer<typeof runReconcilerResponseSchema>;

/**
 * Request to respond to a share offer
 */
export const respondToShareOfferRequestSchema = z.object({
  /** Action to take on the share offer */
  action: z.enum(['accept', 'decline', 'refine']),
  /**
   * With 'refine': what the subject wants changed. The rewrite comes back as `suggestedContent` and nothing is
   * shared; a later 'accept' shares it (M5). Ignored with 'accept': an accept shares the suggestion as shown.
   */
  refinedContent: z.string().optional(),
  /**
   * AR1-12, optional for now: with 'accept', SHA-256 (lowercase hex) of the `suggestedContent` this device showed,
   * exactly as the API returned it, UTF-8. If the offer's suggestion is no longer that text (a refine on another
   * device replaced it), the answer is 409 CONFLICT and nothing is shared.
   */
  shownSuggestionSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

export type RespondToShareOfferRequest = z.infer<typeof respondToShareOfferRequestSchema>;

/**
 * The longest context a subject may share through the refinement chat (AR2-10), in characters: the same bound as an
 * empathy draft (contracts/stages.ts), the other text of Stage 2 the partner reads. The column is ciphertext and sets
 * no limit of its own.
 */
export const REFINEMENT_CONTENT_MAX = 2000;

/** POST /sessions/:id/reconciler/refinement/finalize: the offer, and the text to share (trimmed). */
export const refinementFinalizeRequestSchema = z.object({
  offerId: z.string().uuid(),
  content: z.string().trim().min(1, 'Content is required').max(REFINEMENT_CONTENT_MAX, 'Content too long'),
});

export type RefinementFinalizeRequest = z.infer<typeof refinementFinalizeRequestSchema>;

/**
 * Response after responding to share offer
 */
export const respondToShareOfferResponseSchema = z.object({
  /** Status after response */
  status: z.enum(['ACCEPTED', 'DECLINED', 'shared', 'declined', 'refined']),
  /** If accepted, what was shared */
  sharedContent: z.string().nullable(),
  /** 'refined': the rewritten suggestion, shown to the subject; nothing was shared (M5) */
  suggestedContent: z.string().nullable().optional(),
  /** Message confirming the action */
  confirmationMessage: z.string().optional(),
  /** Whether guesser was updated */
  guesserUpdated: z.boolean().optional(),
  /** The "what you shared" message (for optimistic UI replacement) */
  sharedMessage: z
    .object({
      id: z.string(),
      content: z.string(),
      stage: z.number(),
      timestamp: z.string(),
    })
    .optional(),
});

export type RespondToShareOfferResponse = z.infer<typeof respondToShareOfferResponseSchema>;

/**
 * Reconciler status for a session: the flags that drive the flow, never the analysis (APIB-1, RLS-1).
 */
export const reconcilerStatusResponseSchema = z.object({
  sessionId: z.string(),
  /** Whether reconciler has run */
  hasRun: z.boolean(),
  /** Whether any sharing offers are pending */
  pendingShareOffers: z.number(),
  /** Whether ready to proceed to Stage 3 */
  readyForStage3: z.boolean(),
});

export type ReconcilerStatusResponse = z.infer<typeof reconcilerStatusResponseSchema>;

/**
 * Summary after reconciliation is complete
 */
export const reconcilerSummarySchema = z.object({
  /** AI-generated summary of the empathy exchange */
  summary: z.string(),
  /** Whether ready for next stage */
  readyForNextStage: z.boolean(),
});

export type ReconcilerSummary = z.infer<typeof reconcilerSummarySchema>;
