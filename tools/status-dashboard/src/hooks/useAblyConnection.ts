import { useEffect, useState, useRef, useCallback } from 'react';
import Ably from 'ably';
import { ABLY_CHANNELS, AblyConnectionStatus } from '../constants/ably';
import { api } from '../services/api';

// WARNING: VITE_ABLY_KEY exposes the Ably API key in the client bundle.
// In production, use token auth via the backend /api/brain/ably-token endpoint instead.
// Only set VITE_ABLY_KEY for local development.
const ablyKey = import.meta.env.VITE_ABLY_KEY as string | undefined;
const apiBase = import.meta.env.VITE_API_URL || '';

if (ablyKey && import.meta.env.PROD) {
  console.warn(
    '[useAblyConnection] VITE_ABLY_KEY is set in production! ' +
    'This exposes your Ably API key in the client bundle. ' +
    'Remove VITE_ABLY_KEY and use token auth via the backend instead.'
  );
}

type EventCallback = (data: any) => void;

export type ConnectionState = 'connected' | 'reconnecting' | 'disconnected';

interface UseAblyConnectionOptions {
  channel?: string;
  /** Session ID whose context.updated events to deliver */
  sessionId?: string;
  onSessionCreated?: () => void;
  onBrainActivity?: EventCallback;
  onNewMessage?: EventCallback;
  /** Called when a context.updated event for `sessionId` arrives on the audit stream */
  onContextUpdated?: EventCallback;
}

interface UseAblyConnectionResult {
  status: AblyConnectionStatus;
  connectionState: ConnectionState;
  isConnected: boolean;
  reconnect: () => void;
  subscribe: (event: string, callback: EventCallback) => void;
  unsubscribe: (event: string) => void;
  missedEventCount: number;
  clearMissedCount: () => void;
}

/**
 * Hook for managing Ably real-time connection and subscriptions.
 * Includes recovery logic: reconnection state tracking, manual reconnect,
 * and gap recovery that fetches missed events after disconnection.
 */
export function useAblyConnection(options: UseAblyConnectionOptions = {}): UseAblyConnectionResult {
  const { channel = ABLY_CHANNELS.AI_AUDIT_STREAM } = options;
  const [status, setStatus] = useState<AblyConnectionStatus>('disconnected');
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [missedEventCount, setMissedEventCount] = useState(0);
  const clientRef = useRef<Ably.Realtime | null>(null);
  const channelRef = useRef<Ably.RealtimeChannel | null>(null);
  const subscriptionsRef = useRef<Map<string, EventCallback>>(new Map());
  const lastEventTimestampRef = useRef<number>(Date.now());
  const wasDisconnectedRef = useRef(false);
  const recoveringRef = useRef(false);

  // Store callbacks in refs so they can be updated without reconnecting
  const callbacksRef = useRef({
    onSessionCreated: options.onSessionCreated,
    onBrainActivity: options.onBrainActivity,
    onNewMessage: options.onNewMessage,
    onContextUpdated: options.onContextUpdated,
  });

  // Update refs when callbacks change
  useEffect(() => {
    callbacksRef.current = {
      onSessionCreated: options.onSessionCreated,
      onBrainActivity: options.onBrainActivity,
      onNewMessage: options.onNewMessage,
      onContextUpdated: options.onContextUpdated,
    };
  }, [options.onSessionCreated, options.onBrainActivity, options.onNewMessage, options.onContextUpdated]);

  // Track last event timestamp for recovery
  const trackEvent = useCallback(() => {
    lastEventTimestampRef.current = Date.now();
  }, []);

  useEffect(() => {
    // Use token auth via backend when no direct API key is set
    const ablyOptions: Ably.ClientOptions = ablyKey
      ? { key: ablyKey }
      : {
          authCallback: async (_params, callback) => {
            try {
              const { getAuthHeaders } = await import('../services/api');
              const headers = await getAuthHeaders();
              const res = await fetch(`${apiBase}/api/brain/ably-token`, { headers });
              if (!res.ok) throw new Error(`Ably token request failed: ${res.status}`);
              const json = await res.json();
              callback(null, json.data);
            } catch (err) {
              const message = err instanceof Error ? err.message : 'Unknown error';
              callback({ message, code: 40000, statusCode: 401 } as Ably.ErrorInfo, null);
            }
          },
        };

    if (!ablyKey && !apiBase) {
      console.warn('Neither VITE_ABLY_KEY nor VITE_API_URL set - live updates disabled');
      setStatus('error');
      setConnectionState('disconnected');
      return;
    }

    const client = new Ably.Realtime(ablyOptions);
    clientRef.current = client;

    const ablyChannel = client.channels.get(channel);
    channelRef.current = ablyChannel;

    // Recovery: fetch events that occurred during the disconnection gap
    async function recoverMissedEvents() {
      if (recoveringRef.current) return;
      recoveringRef.current = true;
      const since = lastEventTimestampRef.current;

      try {
        const { sessions } = await api.getSessions();
        const seenIds = new Set<string>();
        let recoveredCount = 0;

        for (const session of sessions.slice(0, 20)) {
          try {
            const { activities } = await api.getSessionActivity(session.id);
            for (const activity of activities) {
              const ts = new Date(activity.createdAt).getTime();
              if (ts > since && !seenIds.has(activity.id)) {
                seenIds.add(activity.id);
                callbacksRef.current.onBrainActivity?.(activity);
                recoveredCount++;
              }
            }
          } catch {
            // Skip failed session fetches
          }
        }

        if (recoveredCount > 0) {
          setMissedEventCount(recoveredCount);
        }
      } catch {
        // Recovery failed silently
      } finally {
        recoveringRef.current = false;
      }
    }

    client.connection.on('connecting', () => {
      setStatus('connecting');
      setConnectionState('reconnecting');
    });
    client.connection.on('connected', () => {
      setStatus('connected');
      setConnectionState('connected');
      // Trigger gap recovery if we were previously disconnected
      if (wasDisconnectedRef.current && !recoveringRef.current) {
        wasDisconnectedRef.current = false;
        recoverMissedEvents();
      }
    });
    client.connection.on('disconnected', () => {
      setStatus('disconnected');
      setConnectionState('reconnecting');
      wasDisconnectedRef.current = true;
    });
    client.connection.on('failed', () => {
      setStatus('error');
      setConnectionState('disconnected');
      wasDisconnectedRef.current = true;
    });
    client.connection.on('suspended', () => {
      setStatus('disconnected');
      setConnectionState('disconnected');
      wasDisconnectedRef.current = true;
    });

    // Set up subscriptions that use refs (so callbacks can be updated)
    ablyChannel.subscribe('session-created', () => {
      trackEvent();
      callbacksRef.current.onSessionCreated?.();
    });
    ablyChannel.subscribe('brain-activity', (msg) => {
      trackEvent();
      callbacksRef.current.onBrainActivity?.(msg.data);
    });
    ablyChannel.subscribe('new-message', (msg) => {
      trackEvent();
      callbacksRef.current.onNewMessage?.(msg.data);
    });

    // context.updated rides the audit stream (M3, review 2026-12-10): the backend no longer publishes it on the
    // participants' session channel, which this token could not subscribe to anyway (/brain/ably-token grants
    // ai-audit-stream only).
    if (options.sessionId) {
      const sessionId = options.sessionId;
      ablyChannel.subscribe('context.updated', (msg) => {
        if (msg.data?.sessionId !== sessionId) return;
        trackEvent();
        callbacksRef.current.onContextUpdated?.(msg.data);
      });
    }

    return () => {
      subscriptionsRef.current.clear();
      ablyChannel.unsubscribe();
      client.close();
      clientRef.current = null;
      channelRef.current = null;
    };
  }, [channel, options.sessionId, trackEvent]); // Reconnect if channel or sessionId changes

  const reconnect = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;

    setConnectionState('reconnecting');
    client.connection.once('connected', () => {
      setConnectionState('connected');
    });
    client.connect();
  }, []);

  const subscribe = useCallback((event: string, callback: EventCallback) => {
    if (channelRef.current) {
      channelRef.current.subscribe(event, (msg) => callback(msg.data));
      subscriptionsRef.current.set(event, callback);
    }
  }, []);

  const unsubscribe = useCallback((event: string) => {
    if (channelRef.current) {
      channelRef.current.unsubscribe(event);
      subscriptionsRef.current.delete(event);
    }
  }, []);

  const clearMissedCount = useCallback(() => {
    setMissedEventCount(0);
  }, []);

  return {
    status,
    connectionState,
    isConnected: status === 'connected',
    reconnect,
    subscribe,
    unsubscribe,
    missedEventCount,
    clearMissedCount,
  };
}
