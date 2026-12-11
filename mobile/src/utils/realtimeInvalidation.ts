import { messageKeys, notificationKeys, sessionKeys, stageKeys } from '../hooks/queryKeys';

export function getPersistedMessageRefreshQueryKeys(sessionId: string) {
  return [
    messageKeys.infinite(sessionId),
    messageKeys.list(sessionId),
    sessionKeys.state(sessionId),
  ];
}

export function getStage2RealtimeInvalidationQueryKeys(sessionId: string) {
  return [
    stageKeys.empathyStatus(sessionId),
    stageKeys.partnerEmpathy(sessionId),
    stageKeys.empathyDraft(sessionId),
    stageKeys.progress(sessionId),
    ...getPersistedMessageRefreshQueryKeys(sessionId),
    stageKeys.pendingActions(sessionId),
    notificationKeys.badgeCount(),
  ];
}

export function getStage3RealtimeInvalidationQueryKeys(sessionId: string) {
  return [
    stageKeys.needs(sessionId),
    stageKeys.needsComparison(sessionId),
    stageKeys.progress(sessionId),
    ...getPersistedMessageRefreshQueryKeys(sessionId),
    stageKeys.pendingActions(sessionId),
    notificationKeys.badgeCount(),
  ];
}

/**
 * The keys a Stage 4 realtime event refetches. `stage4WritePending`: the viewer's own write to a proposal is in flight
 * (cache-first rule 7) — the Stage 4 state is left to that write's response, which carries the partner's change too.
 */
export function getStage4RealtimeInvalidationQueryKeys(
  sessionId: string,
  options: { stage4WritePending?: boolean } = {}
) {
  return [
    ...(options.stage4WritePending ? [] : [stageKeys.stage4(sessionId)]),
    stageKeys.strategies(sessionId),
    stageKeys.strategiesReveal(sessionId),
    stageKeys.agreements(sessionId),
    stageKeys.progress(sessionId),
    ...getPersistedMessageRefreshQueryKeys(sessionId),
    stageKeys.pendingActions(sessionId),
    notificationKeys.badgeCount(),
  ];
}
