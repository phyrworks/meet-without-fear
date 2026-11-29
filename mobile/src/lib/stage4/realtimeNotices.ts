/**
 * The notice a Stage 4 `session.strategies_updated` event shows, if any (work-k5fk.39 F9). A partner who revises
 * after sharing never pulls their stances back: the earlier shared ones stay shown, marked changed, until they share
 * the new ones. The viewer's own change, and every other change, shows nothing (the state refetch shows it).
 */
export function stage4StrategiesUpdatedNotice(
  payload: { change?: string; submittedBy?: string },
  viewerId: string | undefined,
  partnerName: string | null | undefined,
): { title: string; message: string } | null {
  if (payload.change !== 'stage4_selection_revised' || payload.submittedBy === viewerId) return null;
  return {
    title: `${partnerName || 'Your partner'} is revising their stances`,
    message: 'Their earlier stances stay shown, marked changed, until they share the new ones.',
  };
}
