import { useCallback, useRef, useState } from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
  Animated,
  Alert,
  Platform,
} from 'react-native';
import type { PointerEvent as RNPointerEvent } from 'react-native';
import { useRouter } from 'expo-router';
import { Plus, Trash2 } from 'lucide-react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import ReanimatedSwipeable, { type SwipeableMethods } from 'react-native-gesture-handler/ReanimatedSwipeable';
import type { SharedValue } from 'react-native-reanimated';

import { SessionCard } from '@/src/components/SessionCard';
import { SwipeActionScale } from '@/src/components/SwipeActionScale';
import { addressedInvitationLabel, pendingInvitationsOf } from '@/src/utils/addressedInvitation';
import { useSessions, useDeleteSession } from '@/src/hooks/useSessions';
import type { SessionSummaryDTO } from '@meet-without-fear/shared';
import { SessionStatus } from '@meet-without-fear/shared';
import { createStyles } from '@/src/theme/styled';
import { colors } from '@/src/theme';

const SWIPE_PRESS_BLOCK_MS = 650;
const SWIPE_CANCEL_DISTANCE = 8;

/**
 * Sessions tab screen
 * Lists all user's sessions with swipe-to-delete
 */
export default function SessionsScreen() {
  const styles = useStyles();
  const router = useRouter();
  const { data, isLoading, refetch, isRefetching } = useSessions();
  const deleteSession = useDeleteSession();
  const swipeableRefs = useRef<Map<string, SwipeableMethods>>(new Map());
  const swipePressBlockUntilRef = useRef(0);
  const swipeStartRefs = useRef<Map<string, { x: number; y: number }>>(new Map());
  const [openSwipeableId, setOpenSwipeableId] = useState<string | null>(null);

  // Animation refs for optimistic delete with slide-up
  const animationRefs = useRef<Record<string, { opacity: Animated.Value; height: Animated.Value }>>({});
  const layoutHeightsRef = useRef<Record<string, number>>({});
  const [deletingSessions, setDeletingSessions] = useState<Set<string>>(new Set());

  // Helper to get or create animation values for a session
  const getAnimationValues = (sessionId: string) => {
    if (!animationRefs.current[sessionId]) {
      animationRefs.current[sessionId] = {
        opacity: new Animated.Value(1),
        height: new Animated.Value(0),
      };
    }
    return animationRefs.current[sessionId];
  };

  // Filter out archived sessions from display
  const sessions = (data?.items ?? []).filter(
    (s) => s.status !== SessionStatus.ARCHIVED
  );
  // Follow-up invitations addressed to this user (work-k5fk.38 G8): they open the invitation, which asks first (G2).
  const pendingInvitations = pendingInvitationsOf(data);

  const renderPendingInvitations = () =>
    pendingInvitations.length === 0 ? null : (
      <View style={styles.invitations} testID="pending-invitations">
        {pendingInvitations.map((inv) => (
          <TouchableOpacity
            key={inv.id}
            style={styles.invitationRow}
            onPress={() => router.push(`/invitation/${inv.id}`)}
            accessibilityRole="button"
            testID={`pending-invitation-${inv.id}`}
          >
            <Text style={styles.invitationText}>{addressedInvitationLabel(inv)}</Text>
          </TouchableOpacity>
        ))}
      </View>
    );

  const handleNewSession = () => {
    router.push('/session/new');
  };

  const handleSessionPress = useCallback((sessionId: string) => {
    if (openSwipeableId === sessionId || Date.now() < swipePressBlockUntilRef.current) {
      swipeableRefs.current.get(sessionId)?.close();
      setOpenSwipeableId((current) => current === sessionId ? null : current);
      return;
    }

    router.push(`/session/${sessionId}`);
  }, [openSwipeableId, router]);

  const blockPressAfterSwipe = useCallback((sessionId?: string) => {
    swipePressBlockUntilRef.current = Date.now() + SWIPE_PRESS_BLOCK_MS;
    if (sessionId) {
      setOpenSwipeableId(sessionId);
    }
  }, []);

  const handleSwipePointerStart = useCallback((sessionId: string, x: number, y: number) => {
    swipeStartRefs.current.set(sessionId, { x, y });
  }, []);

  const handleSwipePointerMove = useCallback((sessionId: string, x: number, y: number) => {
    const start = swipeStartRefs.current.get(sessionId);
    if (!start) return;

    const dx = Math.abs(x - start.x);
    const dy = Math.abs(y - start.y);
    if (dx > SWIPE_CANCEL_DISTANCE && dx > dy) {
      blockPressAfterSwipe(sessionId);
    }
  }, [blockPressAfterSwipe]);

  const handleSwipePointerEnd = useCallback((sessionId: string) => {
    swipeStartRefs.current.delete(sessionId);
  }, []);

  // All sessions can be deleted
  const canDelete = (status: SessionStatus): boolean => {
    return [
      SessionStatus.RESOLVED,
      SessionStatus.ABANDONED,
      SessionStatus.CREATED,
      SessionStatus.INVITED,
      SessionStatus.ACTIVE,
      SessionStatus.PAUSED,
      SessionStatus.WAITING,
    ].includes(status);
  };

  const handleDelete = useCallback(
    (session: SessionSummaryDTO) => {
      // Close the swipeable
      swipeableRefs.current.get(session.id)?.close();

      const partnerName = session.partner.name || 'this person';
      const isActive = [
        SessionStatus.ACTIVE,
        SessionStatus.PAUSED,
        SessionStatus.WAITING,
      ].includes(session.status);

      const message = isActive
        ? `Delete your session with ${partnerName}? Your partner will be notified and can keep their own data.`
        : `Delete your session with ${partnerName}?`;

      const deleteAfterConfirm = () => {
        // Mark session as deleting immediately
        setDeletingSessions(prev => new Set(prev).add(session.id));

        const animationValues = getAnimationValues(session.id);

        // Use measured height for collapse animation
        const measuredHeight = layoutHeightsRef.current[session.id] || 100;
        animationValues.height.setValue(measuredHeight);

        // Run fade and height collapse simultaneously
        Animated.parallel([
          Animated.timing(animationValues.opacity, {
            toValue: 0,
            duration: 200,
            useNativeDriver: false,
          }),
          Animated.timing(animationValues.height, {
            toValue: 0,
            duration: 300,
            useNativeDriver: false,
          }),
        ]).start(async () => {
          // After animation completes, delete from backend
          try {
            await deleteSession.mutateAsync({ sessionId: session.id });
            // Clean up animation refs
            delete animationRefs.current[session.id];
            delete layoutHeightsRef.current[session.id];
          } catch (error) {
            console.error('Failed to delete session:', error);
            // Reset animations if deletion failed
            animationValues.opacity.setValue(1);
            animationValues.height.setValue(measuredHeight);
            Alert.alert('Error', 'Failed to delete session. Please try again.');
          } finally {
            setDeletingSessions(prev => {
              const newSet = new Set(prev);
              newSet.delete(session.id);
              return newSet;
            });
          }
        });
      };

      if (Platform.OS === 'web') {
        const confirmed = typeof globalThis.confirm === 'function'
          ? globalThis.confirm(message)
          : true;
        if (confirmed) deleteAfterConfirm();
        return;
      }

      Alert.alert('Delete Session', message, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: deleteAfterConfirm,
        },
      ]);
    },
    [deleteSession]
  );

  const renderRightActions = useCallback(
    (
      translation: SharedValue<number>,
      session: SessionSummaryDTO
    ) => {
      if (!canDelete(session.status)) {
        return null;
      }

      return (
        <TouchableOpacity
          style={styles.deleteAction}
          onPress={() => handleDelete(session)}
          accessibilityRole="button"
          accessibilityLabel="Delete session"
        >
          <SwipeActionScale translation={translation}>
            <Trash2 color="#FFFFFF" size={24} />
          </SwipeActionScale>
          <SwipeActionScale translation={translation}>
            <Text style={styles.deleteText}>Delete</Text>
          </SwipeActionScale>
        </TouchableOpacity>
      );
    },
    [handleDelete, styles]
  );

  const renderSessionItem = useCallback(
    ({ item }: { item: SessionSummaryDTO }) => {
      const isDeletable = canDelete(item.status);
      const isDeleting = deletingSessions.has(item.id);
      const isSwipeOpen = openSwipeableId === item.id;
      const animationValues = getAnimationValues(item.id);

      if (Platform.OS === 'web' && isDeletable) {
        return (
          <Animated.View
            onLayout={(e) => {
              const h = e.nativeEvent.layout.height;
              if (h > 0) layoutHeightsRef.current[item.id] = h;
            }}
            style={[
              styles.webSessionRow,
              {
                opacity: animationValues.opacity,
                ...(isDeleting ? { height: animationValues.height, overflow: 'hidden' as const } : {}),
              },
            ]}
          >
            <TouchableOpacity
              style={styles.webSessionPressArea}
              onPress={() => handleSessionPress(item.id)}
              disabled={isDeleting}
            >
              <SessionCard session={item} noMargin />
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.webDeleteButton}
              onPress={() => handleDelete(item)}
              disabled={isDeleting}
              accessibilityRole="button"
              accessibilityLabel="Delete session"
            >
              <Trash2 color="#FFFFFF" size={20} />
            </TouchableOpacity>
          </Animated.View>
        );
      }

      const content = isDeletable ? (
        <ReanimatedSwipeable
          ref={(ref) => {
            if (ref) {
              swipeableRefs.current.set(item.id, ref);
            } else {
              swipeableRefs.current.delete(item.id);
            }
          }}
          renderRightActions={(_progress, translation) =>
            renderRightActions(translation, item)
          }
          overshootRight={false}
          rightThreshold={40}
          onSwipeableOpenStartDrag={() => {
            blockPressAfterSwipe(item.id);
          }}
          onSwipeableWillOpen={() => {
            blockPressAfterSwipe(item.id);
            for (const [sessionId, ref] of swipeableRefs.current) {
              if (sessionId !== item.id) ref.close();
            }
            setOpenSwipeableId(item.id);
          }}
          onSwipeableOpen={() => {
            blockPressAfterSwipe(item.id);
            setOpenSwipeableId(item.id);
          }}
          onSwipeableWillClose={() => {
            blockPressAfterSwipe();
          }}
          onSwipeableClose={() => {
            setOpenSwipeableId((current) => current === item.id ? null : current);
          }}
        >
          <TouchableOpacity onPress={() => handleSessionPress(item.id)} disabled={isDeleting || isSwipeOpen}>
            <SessionCard session={item} noMargin />
          </TouchableOpacity>
        </ReanimatedSwipeable>
      ) : (
        <TouchableOpacity onPress={() => handleSessionPress(item.id)}>
          <SessionCard session={item} noMargin />
        </TouchableOpacity>
      );

      return (
        <Animated.View
          onLayout={(e) => {
            const h = e.nativeEvent.layout.height;
            if (h > 0) layoutHeightsRef.current[item.id] = h;
          }}
          style={[
            {
              opacity: animationValues.opacity,
              ...(isDeleting ? { height: animationValues.height, overflow: 'hidden' } : {}),
            },
          ]}
          onPointerDownCapture={(e: RNPointerEvent) => {
            handleSwipePointerStart(item.id, e.nativeEvent.pageX, e.nativeEvent.pageY);
          }}
          onPointerMoveCapture={(e: RNPointerEvent) => {
            handleSwipePointerMove(item.id, e.nativeEvent.pageX, e.nativeEvent.pageY);
          }}
          onPointerUpCapture={() => handleSwipePointerEnd(item.id)}
          onPointerCancelCapture={() => handleSwipePointerEnd(item.id)}
        >
          {content}
        </Animated.View>
      );
    },
    [
      renderRightActions,
      handleSessionPress,
      deletingSessions,
      openSwipeableId,
      blockPressAfterSwipe,
      handleSwipePointerEnd,
      handleSwipePointerMove,
      handleSwipePointerStart,
    ]
  );

  const renderEmptyState = () => (
    <View style={styles.emptyContainer}>
      <View style={styles.emptyState}>
        <Text style={styles.emptyIcon}>💬</Text>
        <Text style={styles.emptyTitle}>No Sessions Yet</Text>
        <Text style={styles.emptyDescription}>
          Start your first session to begin expressing yourself and being heard
        </Text>
        <TouchableOpacity style={styles.newSessionButton} onPress={handleNewSession}>
          <Plus color="#FFFFFF" size={20} />
          <Text style={styles.newSessionButtonText}>New Session</Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  return (
    <SafeAreaView style={styles.container} edges={['bottom']}>
      {isLoading ? (
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color={colors.accent} />
          <Text style={styles.loadingText}>Loading your sessions…</Text>
        </View>
      ) : sessions.length === 0 && pendingInvitations.length === 0 ? (
        renderEmptyState()
      ) : (
        <FlatList
          data={sessions}
          ListHeaderComponent={renderPendingInvitations}
          renderItem={renderSessionItem}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <RefreshControl refreshing={isRefetching} onRefresh={refetch} />
          }
          ItemSeparatorComponent={() => <View style={styles.separator} />}
        />
      )}

      {/* Floating action button for new session */}
      {sessions.length > 0 && (
        <TouchableOpacity style={styles.fab} onPress={handleNewSession}>
          <Plus color="#FFFFFF" size={28} />
        </TouchableOpacity>
      )}
    </SafeAreaView>
  );
}

const useStyles = () =>
  createStyles((t) => ({
    invitations: {
      gap: 8,
      marginBottom: 12,
    },
    invitationRow: {
      padding: 14,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.accent,
      backgroundColor: colors.bgSecondary,
    },
    invitationText: {
      fontSize: 15,
      fontWeight: '600',
      color: colors.textPrimary,
    },
    container: {
      flex: 1,
      backgroundColor: t.colors.bgPrimary,
    },
    listContent: {
      padding: t.spacing.lg,
    },
    separator: {
      height: t.spacing.md,
    },
    emptyContainer: {
      flex: 1,
      justifyContent: 'center',
      padding: t.spacing['3xl'],
    },
    emptyState: {
      alignItems: 'center',
      gap: t.spacing.lg,
    },
    emptyIcon: {
      fontSize: 48,
    },
    emptyTitle: {
      fontSize: 22,
      fontWeight: '700',
      color: t.colors.textPrimary,
    },
    emptyDescription: {
      fontSize: 16,
      color: t.colors.textSecondary,
      textAlign: 'center',
      lineHeight: 22,
    },
    newSessionButton: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: t.colors.accent,
      paddingHorizontal: t.spacing.xl,
      paddingVertical: t.spacing.lg,
      borderRadius: 12,
      gap: t.spacing.sm,
      marginTop: t.spacing.sm,
    },
    newSessionButtonText: {
      fontSize: 17,
      fontWeight: '600',
      color: t.colors.textPrimary,
    },
    fab: {
      position: 'absolute',
      bottom: 24,
      right: 24,
      width: 56,
      height: 56,
      borderRadius: 28,
      backgroundColor: t.colors.accent,
      justifyContent: 'center',
      alignItems: 'center',
      ...{
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.2,
        shadowRadius: 8,
        elevation: 8,
      },
    },
    loadingContainer: {
      flex: 1,
      justifyContent: 'center',
      alignItems: 'center',
      gap: t.spacing.md,
    },
    loadingText: {
      color: t.colors.textSecondary,
      fontSize: 16,
    },
    // Delete swipe action - matches inner-thoughts styling
    deleteAction: {
      backgroundColor: t.colors.error,
      justifyContent: 'center',
      alignItems: 'center',
      width: 80,
      borderTopRightRadius: t.radius.lg,
      borderBottomRightRadius: t.radius.lg,
    },
    deleteText: {
      color: '#FFFFFF',
      fontSize: 12,
      fontWeight: '600',
      marginTop: 4,
    },
    webSessionRow: {
      flexDirection: 'row',
      alignItems: 'stretch',
      gap: t.spacing.xs,
    },
    webSessionPressArea: {
      flex: 1,
      minWidth: 0,
    },
    webDeleteButton: {
      width: 48,
      borderRadius: t.radius.lg,
      backgroundColor: t.colors.error,
      alignItems: 'center',
      justifyContent: 'center',
    },
  }));
