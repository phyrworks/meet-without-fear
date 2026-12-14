---
title: External Integrations
sidebar_position: 6
description: "Analysis Date: 2026-03-11"
created: 2026-03-11
updated: 2026-05-31
status: living
---
# External Integrations

**Analysis Date:** 2026-03-11

## APIs & External Services

**Authentication & Identity:**
- Clerk - User authentication and management
  - SDK: `@clerk/express` (backend), `@clerk/clerk-expo` (mobile), `@clerk/nextjs` (website)
  - Auth: `CLERK_SECRET_KEY` (backend), `CLERK_PUBLISHABLE_KEY` (mobile/website)
  - Implementation: JWT token verification in `backend/src/middleware/auth.ts`
  - Tokens stored in Clerk; a user signs in through a `user_identity` row (provider `clerk`, subject = the Clerk user id; work-k5fk.1)

**AI & Large Language Models:**
- AWS Bedrock - Claude models for AI responses
  - SDKs:
    - `@anthropic-ai/bedrock-sdk` (AnthropicBedrock client) — used for Claude model interactions (Sonnet, Haiku) via Messages API
    - `@aws-sdk/client-bedrock-runtime` (BedrockRuntimeClient) — used only for Titan embeddings via InvokeModelCommand
  - Models:
    - Claude Sonnet 4.5 (`global.anthropic.claude-sonnet-4-5-20250929-v1:0`) — user-facing responses, empathetic dialogue
    - Claude Haiku 4.5 (`global.anthropic.claude-haiku-4-5-20251001-v1:0`) — internal mechanics: intent detection, classification, planning
    - Amazon Titan Embed Text v2 (`amazon.titan-embed-text-v2:0`) — vector embeddings for context retrieval
  - Model overrides: `BEDROCK_SONNET_MODEL_ID`, `BEDROCK_HAIKU_MODEL_ID`, `BEDROCK_TITAN_EMBED_MODEL_ID`
  - Auth: `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`
  - Files: `backend/src/lib/bedrock.ts` (client setup), `backend/src/services/ai.ts` (high-level API)
  - Pricing (per 1M tokens; code constants in `bedrock.ts` and `brain.ts` are per 1K tokens):
    - Sonnet 4.5 — $3.00 input, $15.00 output, $0.30 cache-read, $3.75 cache-write.
    - Haiku 4.5 — $1.00 input, $5.00 output, $0.10 cache-read, $1.25 cache-write.
    - See `PRICING` in `bedrock.ts` for per-model entries (including legacy models).
  - Prompt caching: two layers.
    1. System prompts use a 2-block architecture — a static block with `cache_control: { type: 'ephemeral' }` reused across turns within a stage, and a dynamic per-turn block that is not cached (see `stage-prompts.ts`). Sonnet accepts `string | PromptBlocks` (via `SonnetCompletionOptions.systemPrompt`) so it can split the prompt; Haiku's `systemPrompt` is `string` only. `getModelCompletion()` wraps string prompts in a single ephemeral-cached system block for both models, so Haiku's system prompt is also cached — it just can't be split.
    2. Conversation history prefix caching — `cache_control` is added to the second-to-last message in every Bedrock request, so each subsequent turn replays the entire prior conversation as a cache hit. See `docs/backend/prompt-caching.md` for details.
  - Extended thinking: `CompletionOptions` / `SonnetCompletionOptions` accept an optional `thinkingBudget?: number` to request interleaved thinking tokens.
  - Circuit breakers: `bedrockCircuitBreaker` and `embeddingCircuitBreaker` are defined in `backend/src/utils/circuit-breaker.ts` and used by `backend/src/lib/bedrock.ts`. When OPEN they log a `[Bedrock] Circuit breaker OPEN - skipping <model> call for <operation>` warning and return `null`, so AI callers must handle a null response. Ably has its own `ablyCircuitBreaker` (see Realtime below).
  - Titan embeddings: `getEmbedding()` hard-truncates the input at 30,000 characters — chosen as a rough ceiling to stay inside Titan's ~8,000-token input limit. Titan has no native batch endpoint, so `getEmbeddings()` (plural) parallelizes by mapping `getEmbedding` across the inputs.
  - Streaming: `StreamEvent` union includes `{ type: 'done'; usage: {...}; error: string }` — a non-empty `error` on the terminal `done` event means the stream failed partway, callers must check.
  - E2E fixture mode: when `E2E_FIXTURE_ID` is set, `getSonnetResponse` / `getSonnetStreamingResponse` route through `getFixtureOperationResponse()` / `getFixtureResponseByIndex()` instead of Bedrock. `MOCK_LLM=true` is a cross-model kill-switch: `getModelCompletion()` logs `[Bedrock] MOCK_LLM enabled, skipping <model> call` and returns `null` immediately, short-circuiting both Sonnet and Haiku (callers must handle the null).
  - Cost attribution: `CompletionOptions.sessionId` / `.turnId` are optional at the type level (`sessionId?: string`) but required in practice — `SonnetStreamingOptions.sessionId` is non-optional, and call sites/telemetry assume both are present for `BrainActivity` attribution.
  - Haiku JSON retry: `getHaikuJson()` retries once with operation suffix `-retry` if the first response fails JSON parsing, before returning `null`.
  - Legacy model support: `PRICING` still includes entries for `claude-sonnet-4-6`, `claude-3-5-sonnet-20241022-v2:0`, and `claude-3-5-haiku-20241022-v1:0`, and a legacy `BEDROCK_MODEL_ID` export aliases Sonnet. Safe to reference when resurrecting old calls; new call sites should use the named constants.
  - Prompt debug logging (local dev only): every Bedrock prompt + response is written to `backend/tmp/prompts/` as paired `<stem>.txt` / `<stem>_response.txt` files when `ENABLE_PROMPT_LOGGING=true` **and** `NODE_ENV !== 'production'`. Disabled by default. Directory is gitignored.

**Real-time Communication:**
- Ably - WebSocket-based pub/sub messaging
  - SDK: `ably` (backend and mobile)
  - Auth: `ABLY_API_KEY` (backend only). Mobile fetches short-lived tokens from the backend via `GET /api/v1/auth/ably-token` (`mobile/src/lib/ably.ts` calls the API client with the relative path `'/auth/ably-token'`, which picks up the `/api/v1` base URL). The client prefers a full JWT `token` in the response over an Ably `tokenRequest` to avoid an extra round-trip.
  - Channel format: `meetwithoutfear:session:${sessionId}` and `meetwithoutfear:user:${userId}` (see `shared/src/dto/realtime.ts`)
  - Routing (M3, review 2026-12-10): the session channel reaches both partners' devices, so it carries only what both may know. An event addressed to one participant (`forUserId`, or an inline message's `forUserId`) is published on that participant's user channel instead, never on the session channel (`addresseeOf` in `backend/src/services/realtime.ts`), and its member ping (`session.updated`) goes to the addressee only. Mobile's `useRealtime` listens on the user channel too and takes the session events whose `sessionId` is its session; it never handles an addressed event from the session channel. With "Show activity status" off, `partner.activity` and `partner.session_viewed` (and the per-view status ping) are not sent, and `partner.share_tab_viewed` is not sent (its read-receipt ping still is).
  - 57 event types (54 `SessionEventType` + 3 `UserEventType`) across session, user, empathy, and system events
  - Audit stream channel: `ai-audit-stream` (when `ENABLE_AUDIT_STREAM=true`). `context.updated` goes here, not on the session channel; the status dashboard filters it by session.
  - Fire-and-forget message patterns for non-blocking event publishing
  - Circuit breaker integration: `ablyCircuitBreaker` in `publishSessionEvent()` and `publishUserEvent()` — fast-fails when Ably is in OPEN state, records success/failure for state tracking
  - **Event payload contract**: `shared/src/contracts/realtime.ts` is the single source of truth for what each event carries. It maps every `SessionEventType` and `UserEventType` to a zod payload schema, in the same shape as the SSE contract in `shared/src/contracts/stream.ts`. Two tiers are derived from one shape declaration per event:
    - Runtime schemas (`SESSION_EVENT_DATA_SCHEMAS`) use `.passthrough()`, so unknown keys are preserved rather than rejected — a newer backend can add a field without an older client dropping the event.
    - `SessionEventPublishData<E>` is derived *without* passthrough, so backend publishers get excess-property checking: publishing an unknown event name or an unknown/misspelled key is a compile error. Because TypeScript's excess-property check only covers fresh object literals, the publishers additionally apply `NoExtraSessionEventKeys`, which closes the width-subtyping route a widened variable or nested spread would otherwise take. That guarantee covers keys **statically visible at the call site**; a value first annotated as the contract type erases the surplus key from its type while still carrying it at runtime, and no type-level construct can catch that. It is not closed by stripping unknown keys at publish time, because `.passthrough()` exists precisely so unknown fields survive — stripping would remove fields that are on the wire today.
    - Most payload fields are optional, because several events have multiple publishers with materially different key sets (`partner.stage_completed` has five, `session.resolved` six). The key *set* is still exact, so typos are caught.
  - Consumer boundary: mobile parses incoming payloads with `parseSessionEvent` / `parseUserEventData` before a handler reads them (`mobile/src/hooks/useRealtime.ts`). An unrecognised event *name* is never a failure — on the session channel it falls back to envelope validation, and on the user channel it bypasses parsing entirely, so a newer backend event still reaches the client.
    - Session channel: a payload is dropped only when it is not an object, when `sessionId` is missing or not a string, or when a declared field carries the wrong type.
    - User channel: only `memory.suggested` is dropped on a validation failure, because it is the one user event whose handler reads its payload. Every other user event just triggers a session-list refetch and ignores its data, so a malformed one is logged and still refetches rather than costing the user a refresh.
  - To add an event: add the name to `SessionEventType` and a shape to `SESSION_EVENT_SHAPES`. Compile-time assertions in `contracts/realtime.ts` and the conformance test in `shared/src/contracts/__tests__/realtime.contract.test.ts` fail if the union and the schema registry drift apart.
  - Files: `backend/src/services/realtime.ts` (publishers), `shared/src/contracts/realtime.ts` (payload contract), `shared/src/dto/realtime.ts` (channel names + event type unions), `shared/src/testing/realtime-fixtures.ts` (recorded publisher payloads), `mobile/src/hooks/useRealtime.ts` (consumer boundary)

**Voice Transcription:**
- AssemblyAI - Real-time voice-to-text streaming
  - SDK: None — direct HTTP and WebSocket (no npm package required)
  - Auth: `ASSEMBLYAI_API_KEY`
  - Token endpoint: `GET https://streaming.assemblyai.com/v3/token?expires_in_seconds=300` (backend fetches token)
  - Backend route: `POST /api/v1/voice/token` — proxies token request, returns `{ token, expiresInSeconds: 300 }`
  - Mobile usage (Phase 17): Mobile uses token to open WebSocket at `wss://streaming.assemblyai.com/v3/ws?token=<token>&sample_rate=16000` for real-time transcription
  - Rate limit: `authRateLimit` (30 req/min per user)
  - Implementation: `backend/src/controllers/voice.ts`, `backend/src/routes/voice.ts`
  - Error handling: 500 if `ASSEMBLYAI_API_KEY` unset, 502 if AssemblyAI returns non-200

**Email Service:**
- Resend - Transactional email delivery
  - SDK: `resend`
  - Auth: `RESEND_API_KEY`
  - Sender: `FROM_EMAIL` (default: onboarding@resend.dev in dev)
  - Use cases: Invitation emails to partners
  - Files: `backend/src/services/email.ts`

**Push Notifications:**
- Expo Push Service - Mobile push notifications
  - SDK: `expo-server-sdk`
  - Tokens: one `user_device` row per install, bound to the Clerk sign-in that registered it; sent to only while
    that sign-in is active and the token was registered within 90 days (`backend/src/services/push-session-gate.ts`,
    `docs/backend/api/auth.md`)
  - The realtime event is published first; the push is sent after it, never awaited by the request
  - Files: `backend/src/services/push.ts`, `backend/src/services/push-session-gate.ts`

**Analytics & Monitoring:**
- Mixpanel - Event analytics
  - SDK: `mixpanel-react-native` (mobile/native), `mixpanel-browser` (mobile/Expo web build)
  - Auth: `EXPO_PUBLIC_MIXPANEL_TOKEN` (environment variable, public token)
  - Tracking: Session events, user actions, completion milestones
  - PII posture: Users are identified only by pseudonymous Clerk user ID. `setUserProperties` sends only `last_login_at`; real name and email are never sent to Mixpanel.
  - Files:
    - Mobile (native): `mobile/src/services/mixpanel.ts`, `mobile/src/services/analytics.ts`, `mobile/src/components/MixpanelInitializer.tsx`
    - Mobile (Expo web build): `mobile/src/services/mixpanel.web.ts` (platform override using `mixpanel-browser`)
    - Website: Google Analytics via Next.js
  - Analytics Opt-Out:
    - Function: `setAnalyticsOptOut(optedOut: boolean)` (exported from `mixpanel.web.ts` for Expo web)
    - Behavior: When opted out (`true`), all analytics operations are suppressed: `track()`, `identify()`, `alias()`, `setUserProperties()`, and `setUserPropertiesOnce()` become no-ops
    - Integration point: Called from user privacy settings when user opts out of analytics collection

## Data Storage

**Primary Database:**
- PostgreSQL
  - Connection: `DATABASE_URL` environment variable
  - Client: Prisma ORM (`@prisma/client`)
  - Schema: `backend/prisma/schema.prisma`
  - Migrations: Tracked in `backend/prisma/migrations/`
  - Extensions enabled: postgresqlExtensions preview feature (for future vector support)

**Key Tables:**
- `User` - User accounts with Clerk integration
- `Session` - Conversation sessions between two partners
- `Message` - Chat messages with role (USER/AI)
- `Invitation` - Session invitations sent between users
- `StageProgress` - Track which stage each user is on
- `EmpathyDraft`, `EmpathyValidation` - Empathy response drafting and validation
- `StrategyProposal`, `StrategyRanking` - Conflict resolution strategies
- `GlobalFacts` - Consolidated user knowledge (stored as JSON)
- `BrainActivity` - Telemetry on LLM usage (tokens, costs, duration)
- `NeedScore`, `NeedsAssessmentState` - Inner Work: needs assessment data
- `Person` - People tracking for relationship context
- `GratitudeEntry` - Inner Work: gratitude practice logs
- `MeditationSession`, `MeditationStats` - Inner Work: meditation tracking

**File Storage:**
- Not detected - All data stored in PostgreSQL (no S3, Cloudinary, etc.)
- Session audio and media: Likely handled via Expo FileSystem locally on device

**Caching:**
- React Query - Client-side cache on mobile
  - Query keys centralized in `mobile/src/hooks/queryKeys.ts`
  - Optimistic updates via `onMutate` in mutations
  - Cache invalidation triggers server data refetch
- No server-side caching detected (Redis, Memcached)

## Authentication & Identity

**Auth Provider:**
- Clerk (fully managed authentication)
  - Backend: JWT token verification in `backend/src/middleware/auth.ts`
  - Mobile: `@clerk/clerk-expo` with session-based auth
  - Website: `@clerk/nextjs` with Next.js middleware
  - Token flow: Mobile gets JWT from Clerk, passes in `Authorization: Bearer` header to API
  - User sync: no Clerk webhooks; the auth middleware creates the `user` row and its `user_identity` (provider `clerk`, subject = the Clerk user id) on the first authenticated request, through `mwf_auth`'s `app.create_user`, from the Clerk user's verified primary email only, and never re-binds an existing account by email (see `docs/backend/api/auth.md`)

**Session Handling:**
- Mobile: Clerk session stored in Expo Secure Store
- Backend: Stateless JWT validation per request
- No separate session table (JWT-based)

## Monitoring & Observability

**Error Tracking:**
- Winston structured logger (`backend/src/lib/logger.ts`) with JSON output in production, pretty-print in development
- Automatic request context injection: turnId, sessionId, userId, requestId
- Sentry transport: error-level logs forwarded to Sentry via custom SentryTransport
- Backend Sentry: initialized in `backend/src/server.ts` (`tracesSampleRate: 1.0`, enabled only with `SENTRY_DSN`)
  - The SDK attaches the incoming request (URL, headers, cookies, body, client ip) to error events, and the URL, client
    ip, user agent and every header to each request's spans. `beforeSend` and `beforeSendTransaction`
    (`backend/src/lib/sentry-scrub.ts`) rebuild every event from an allow-list: `request` keeps its method and URL only;
    `user` is dropped; span attributes, contexts and breadcrumb data are kept only by name; ip, address, user-agent,
    header, cookie, token and query keys are dropped from `extra` and `tags`; every URL or path in a kept string loses
    its query and fragment, and invitation ids and topic tags are replaced by `:id` / `:tag` (`logPath`, and the
    shared `redactTopicTags` over the whole text, since a raw theme has spaces); a UUID under any key naming an
    invitation, at any depth, is replaced too (shared `redactInvitationRefsDeep`); ip addresses in text are replaced;
    stack frames keep no local variables. The logger's Sentry transport uses the same client,
    so the same hooks.
  - The request log (`app.ts`) and the error log write `logPath(req.path)`: no query, no invitation id, no topic tag.
- Mobile Sentry: initialized in `mobile/app/_layout.tsx`
  - `sendDefaultPii: false` — prevents automatic PII capture
  - Console breadcrumbs off: `breadcrumbsIntegration({ console: false })` replaces the SDK default, so console lines never reach an event. A mobile lint rule (`mobile/.eslintrc.js`) refuses a console call that logs content
  - `beforeBreadcrumb`, `beforeSend` and `beforeSendTransaction` run `mobile/src/lib/sentryScrub.ts`: every URL-like string anywhere in the breadcrumb, event or transaction loses its query string and fragment (the TTS text travels as `?text=`); query and client-address attributes are dropped; name keys are stripped from extras and breadcrumb data; invitation ids are redacted
  - On web, `@sentry/react-native` resolves to `mobile/src/shims/sentry-web.ts`, which sends nothing
  - `tracesSampleRate: 0.2` (20% performance trace sampling)
- LLM telemetry: `llm-telemetry.ts` tracks token usage, cost, duration per turn
- Brain Activity: Stored in `BrainActivity` table for audit and cost analysis (brain service)
- TurnTrace: Request-scoped logging via AsyncLocalStorage captures `turnId` for correlating logs

**Logs:**
- Backend: Winston structured logger outputs JSON to stdout in production (container/platform capture), pretty-print in development
- Mobile: Mixpanel events for user actions; optional debug logs in development
- No centralized log aggregation detected (beyond container stdout capture)

**Telemetry:**
- LLM Call Telemetry: `backend/src/services/llm-telemetry.ts` tracks token usage, cost, duration per turn
- Brain Activity: Stored in `BrainActivity` table for audit and cost analysis
- No APM (Application Performance Monitoring) detected

## CI/CD & Deployment

**Hosting:**
- Backend: AWS Lightsail (`us-west-2`), Dockerized Node.js 26 API behind Caddy HTTPS at `api.meetwithoutfear.com`. PostgreSQL 18 with pgvector runs on the same server with no public database port. GitHub Actions deploys through OIDC and S3; see [the AWS runbook](../../infra/aws/README.md).
- Mobile: Expo EAS (Expo Application Services)
  - iOS distribution: TestFlight → App Store
  - Android distribution: Google Play Store
- Website: Vercel (see `website/vercel.json`)
- Docs Site: Vercel

**Mobile Build Service:**
- EAS Build (Expo cloud build infrastructure)
  - Config: `mobile/eas.json` with profiles for development, simulator, preview, production, APK
  - Versioning: Controlled by `mobile/app.json` with auto-increment support
  - Environment-specific config: API URLs and tokens injected per build profile

**Build & Deploy Scripts:**
- `npm run deploy:mobile:ios` - iOS production build and TestFlight submission
- `npm run deploy:mobile:android` - Android APK build
- `npm run deploy:ios:prepare` / `deploy:ios:release` - Manual iOS release workflow
- `npm run deploy:android:prepare` / `deploy:android:release` - Manual Android release workflow
- Files: `scripts/deploy-*.js`, `scripts/update-build-number.js`

**CI Pipeline:**
- GitHub Actions workflows configured in `.github/workflows/`
- E2E tests: Manual via `npm run e2e` (Playwright against live backend/mobile)
- Test & type check via `npm run test` and `npm run check` (monorepo-wide)

## Environment Configuration

**Required env vars (Backend):**
- `DATABASE_URL` - PostgreSQL connection
- `ABLY_API_KEY` - Real-time messaging
- `CLERK_SECRET_KEY` - Auth verification
- `AWS_REGION` - AWS region for Bedrock (default: us-east-1)
- `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` - AWS credentials
- `BEDROCK_HAIKU_MODEL_ID`, `BEDROCK_SONNET_MODEL_ID` - Claude model IDs
- `RESEND_API_KEY` - Email service
- `FROM_EMAIL` - Sender email address
- `PORT` - Server port (default: 3000)

**Optional env vars (Backend):**
- `ASSEMBLYAI_API_KEY` - AssemblyAI key for voice transcription (required for `/voice/token` endpoint)
- `MOCK_LLM=true` - Toggle mock LLM responses for E2E testing
- `E2E_AUTH_BYPASS=true` - Bypass auth for E2E tests; honoured only with `NODE_ENV` `development`, `test` or `e2e` (the local replica) (the API refuses to start otherwise)
- `E2E_FIXTURE_ID` - Use pre-canned responses for E2E tests
- `ENABLE_PROMPT_LOGGING` - Enable prompt debug logging (dev only, blocked in production)
- `ENABLE_AUDIT_STREAM` - Enable AI audit stream channel for monitoring
- `BEDROCK_TITAN_EMBED_MODEL_ID` - Override Titan embedding model ID
- `OPENAI_API_KEY` - OpenAI API key (for voice preview generation in `tts.ts` and `generate-voice-previews.ts`)
- `TWILIO_ACCOUNT_SID` - **Planned / Not yet implemented** — no code references exist
- `TWILIO_AUTH_TOKEN` - **Planned / Not yet implemented** — no code references exist
- `TWILIO_PHONE_NUMBER` - **Planned / Not yet implemented** — no code references exist
- `FIELD_ENCRYPTION_KEY` - AES-256 key for application-level field encryption (optional, graceful degradation if not set)

**Required env vars (Mobile):**
- `EXPO_PUBLIC_API_URL` - Backend API base URL
- `EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY` - Clerk public key
- `EXPO_PUBLIC_MIXPANEL_TOKEN` - Mixpanel token

**Required env vars (Website):**
- `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` - Clerk public key
- `CLERK_SECRET_KEY` - Clerk secret key
- `NEXT_PUBLIC_MIXPANEL_TOKEN` - Mixpanel token (optional for web)

**Secrets location:**
- `.env` files (git-ignored, not committed)
- EAS secrets for mobile builds (stored in Expo cloud)
- Environment variables in Vercel project settings for deployments

## Webhooks & Callbacks

**Incoming Webhooks:**
- None. No webhook receivers are implemented for Clerk, Stripe, or other services.
- Clerk sign-out and push (owner decision 2026-12-14): a push token is bound to the Clerk sign-in that registered it,
  and before sending, the backend asks Clerk whether that sign-in is still active (`clerkClient.sessions.getSession`,
  5-minute cache, 2-second lookup timeout; see `docs/backend/api/auth.md`). So a sign-out normally reaches push
  within about 5 minutes, on the next push attempt. While Clerk cannot be reached, a cached `active` answer is used
  for up to 60 minutes (`SESSION_STATUS_STALE_MS`), so in an outage a signed-out phone can keep getting pushes for
  up to an hour. Clearing the token at the moment of sign-out would need a Clerk `session.ended` webhook receiver. That
  receiver must verify Clerk's Svix signature with a signing secret (a new `CLERK_WEBHOOK_SIGNING_SECRET` in each
  environment), must reject unsigned or replayed deliveries, and would clear tokens through `mwf_worker`'s
  only-to-NULL grant. It is not built; it needs the owner to create the endpoint in Clerk and store the secret.

**Outgoing Webhooks:**
- Not detected - No outbound webhooks to external services

**Realtime Event Subscriptions:**
- Ably channels subscribe on mobile and backend
- Event types: Partner session events, message updates, empathy submissions, stage completions
- Consumers: `mobile/src/hooks/useSessionEventHandler.ts` handles Ably events with cache updates (extracted from useUnifiedSession)

---

*Integration audit: 2026-03-12*
