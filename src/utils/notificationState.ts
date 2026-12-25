/**
 * Pure, deterministic, StrictMode-safe state reducer for customer-facing notification centers
 * (Customer Relationship Space & Customer Portal).
 *
 * Guarantees:
 * - Zero side effects, zero external setters, and zero clock calls (`Date.now`/`new Date`) inside reducer.
 * - Deterministic output for identical `(state, action)` inputs (React 19 StrictMode & concurrent safe).
 * - Bounded FIFO recent-ID tracking (`MAX_RECENT_IDS = 200`) preserved across `FETCH_SUCCESS` and
 *   `READ_ALL` so delayed duplicate WS / cross-tab `READ` or `CREATED` events after an authoritative
 *   fetch cannot corrupt `unreadCount` or duplicate records — even for off-page notifications.
 * - Server-clock `lastReadAllAtMs` watermark prevents delayed pre-`READ_ALL` off-page `READ` events
 *   from decrementing badges for newer notifications without suffering browser/server clock skew.
 */

export type NotificationLoadStatus = 'idle' | 'loading' | 'loaded' | 'error';

export const MAX_RECENT_NOTIFICATION_IDS = 200;

export interface CustomerNotificationItem {
  id: string;
  organizationId?: string;
  audienceType?: string;
  customerId?: string | null;
  eventType?: string;
  priority?: string;
  title: string;
  body: string;
  deepLink?: string | null;
  isRead: boolean;
  readAt?: string | null;
  metadata?: Record<string, unknown>;
  createdAt?: string;
  [key: string]: unknown;
}

export interface CustomerNotificationState {
  items: CustomerNotificationItem[];
  unreadCount: number;
  total: number;
  hasMore: boolean;
  status: NotificationLoadStatus;
  isRefreshing: boolean;
  loadingMore: boolean;
  error: string | null;
  /**
   * Bounded FIFO list of recently observed read notification IDs (<= 200).
   * Preserved across FETCH_SUCCESS and READ_ALL so delayed duplicate WS / cross-tab READ
   * events arriving after an authoritative server sync cannot double-decrement unreadCount.
   */
  recentReadIds: string[];
  /**
   * Bounded FIFO list of recently observed created/fetched notification IDs (<= 200).
   * Preserved across FETCH_SUCCESS so delayed duplicate WS CREATED events for notifications
   * that are off-page or already reconciled cannot duplicate records or re-increment unreadCount.
   */
  recentCreatedIds: string[];
  /** Server-timestamp watermark (ms) of the latest READ_ALL event to filter delayed pre-READ_ALL off-page READs. */
  lastReadAllAtMs: number | null;
}

export const INITIAL_CUSTOMER_NOTIFICATION_STATE: CustomerNotificationState = {
  items: [],
  unreadCount: 0,
  total: 0,
  hasMore: false,
  status: 'idle',
  isRefreshing: false,
  loadingMore: false,
  error: null,
  recentReadIds: [],
  recentCreatedIds: [],
  lastReadAllAtMs: null,
};

export type CustomerNotificationAction =
  | { type: 'RESET' }
  | { type: 'FETCH_START' }
  | {
      type: 'FETCH_SUCCESS';
      items: CustomerNotificationItem[];
      unreadCount: number;
      total?: number;
      hasMore?: boolean;
    }
  | { type: 'FETCH_ERROR'; message: string }
  | { type: 'LOAD_MORE_START' }
  | {
      type: 'LOAD_MORE_SUCCESS';
      items: CustomerNotificationItem[];
      unreadCount: number;
      total?: number;
      hasMore?: boolean;
    }
  | { type: 'LOAD_MORE_ERROR'; message: string }
  | { type: 'WS_NOTIFICATION_CREATED'; notification: CustomerNotificationItem | null | undefined }
  | { type: 'MARK_READ_APPLIED'; notificationId: string; readAt?: string | null }
  | { type: 'MARK_ALL_READ_APPLIED'; readAt?: string | null }
  | { type: 'ACTION_ERROR'; message: string };

function parseTimestampMs(raw?: string | null): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function appendBoundedIds(existing: string[], additions: string[]): string[] {
  if (additions.length === 0) return existing;
  const set = new Set(existing);
  let changed = false;
  const next = [...existing];
  for (const rawId of additions) {
    const id = String(rawId || '').trim();
    if (!id || set.has(id)) continue;
    set.add(id);
    next.push(id);
    changed = true;
  }
  if (!changed) return existing;
  return next.length > MAX_RECENT_NOTIFICATION_IDS
    ? next.slice(next.length - MAX_RECENT_NOTIFICATION_IDS)
    : next;
}

export function customerNotificationReducer(
  state: CustomerNotificationState,
  action: CustomerNotificationAction
): CustomerNotificationState {
  switch (action.type) {
    case 'RESET':
      return INITIAL_CUSTOMER_NOTIFICATION_STATE;

    case 'FETCH_START':
      return {
        ...state,
        status: state.status === 'loaded' ? 'loaded' : 'loading',
        isRefreshing: true,
      };

    case 'FETCH_SUCCESS': {
      const nextItems = Array.isArray(action.items) ? action.items : [];
      const nextUnread = Math.max(0, Number(action.unreadCount || 0));
      const nextTotal = Math.max(nextItems.length, Number(action.total ?? nextItems.length));
      const fetchedIds = nextItems.map(i => i.id).filter(Boolean);
      const fetchedReadIds = nextItems.filter(i => i.isRead && i.id).map(i => i.id);
      return {
        ...state,
        items: nextItems,
        unreadCount: nextUnread,
        total: nextTotal,
        hasMore: Boolean(action.hasMore),
        status: 'loaded',
        isRefreshing: false,
        loadingMore: false,
        error: null,
        // Preserve bounded recent IDs across authoritative fetches so delayed duplicate WS events cannot re-apply
        recentCreatedIds: appendBoundedIds(state.recentCreatedIds, fetchedIds),
        recentReadIds: appendBoundedIds(state.recentReadIds, fetchedReadIds),
      };
    }

    case 'FETCH_ERROR':
      return {
        ...state,
        status: state.status === 'loaded' ? 'loaded' : 'error',
        isRefreshing: false,
        error: action.message || 'Unable to load notifications right now.',
      };

    case 'LOAD_MORE_START':
      return {
        ...state,
        loadingMore: true,
      };

    case 'LOAD_MORE_SUCCESS': {
      const incoming = Array.isArray(action.items) ? action.items : [];
      const seen = new Set(state.items.map(i => i.id));
      const merged = [...state.items];
      for (const item of incoming) {
        if (item && item.id && !seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
      const nextUnread = Math.max(0, Number(action.unreadCount ?? state.unreadCount));
      const nextTotal = Math.max(merged.length, Number(action.total ?? merged.length));
      const incomingIds = incoming.map(i => i.id).filter(Boolean);
      const incomingReadIds = incoming.filter(i => i.isRead && i.id).map(i => i.id);
      return {
        ...state,
        items: merged,
        unreadCount: nextUnread,
        total: nextTotal,
        hasMore: Boolean(action.hasMore),
        status: 'loaded',
        loadingMore: false,
        error: null,
        recentCreatedIds: appendBoundedIds(state.recentCreatedIds, incomingIds),
        recentReadIds: appendBoundedIds(state.recentReadIds, incomingReadIds),
      };
    }

    case 'LOAD_MORE_ERROR':
      return {
        ...state,
        loadingMore: false,
        error: action.message || 'Unable to load older notifications.',
      };

    case 'WS_NOTIFICATION_CREATED': {
      const incoming = action.notification;
      if (!incoming || !incoming.id) return state;
      if (incoming.audienceType && incoming.audienceType !== 'CUSTOMER') return state;
      if (state.recentCreatedIds.includes(incoming.id) || state.items.some(item => item.id === incoming.id)) {
        return state;
      }
      const alreadyRead = Boolean(incoming.isRead) || state.recentReadIds.includes(incoming.id);
      const normalizedItem: CustomerNotificationItem = alreadyRead
        ? { ...incoming, isRead: true }
        : incoming;
      const nextItems = [normalizedItem, ...state.items];
      return {
        ...state,
        items: nextItems,
        unreadCount: alreadyRead ? state.unreadCount : state.unreadCount + 1,
        total: Math.max(nextItems.length, state.total + 1),
        status: state.status === 'idle' ? 'loaded' : state.status,
        recentCreatedIds: appendBoundedIds(state.recentCreatedIds, [incoming.id]),
        recentReadIds: alreadyRead ? appendBoundedIds(state.recentReadIds, [incoming.id]) : state.recentReadIds,
      };
    }

    case 'MARK_READ_APPLIED': {
      const targetId = String(action.notificationId || '').trim();
      if (!targetId) return state;
      const readAt = action.readAt ?? null;
      const readAtMs = parseTimestampMs(readAt);
      const idx = state.items.findIndex(item => item.id === targetId);
      const alreadyCounted = state.recentReadIds.includes(targetId);

      if (idx >= 0) {
        const existing = state.items[idx];
        if (existing.isRead && alreadyCounted) {
          return state;
        }
        const shouldDecrement = !existing.isRead && !alreadyCounted;
        const nextItems = existing.isRead
          ? state.items
          : state.items.map((item, i) =>
              i === idx ? { ...item, isRead: true, readAt: item.readAt || readAt } : item
            );
        return {
          ...state,
          items: nextItems,
          unreadCount: shouldDecrement ? Math.max(0, state.unreadCount - 1) : state.unreadCount,
          recentReadIds: appendBoundedIds(state.recentReadIds, [targetId]),
        };
      }

      // Off-page READ synchronization (notification is not on the currently loaded page).
      // Ignore if already counted in bounded recentReadIds OR if its server readAt predates/equals the last READ_ALL watermark.
      if (alreadyCounted) {
        return state;
      }
      if (readAtMs !== null && state.lastReadAllAtMs !== null && readAtMs <= state.lastReadAllAtMs) {
        return {
          ...state,
          recentReadIds: appendBoundedIds(state.recentReadIds, [targetId]),
        };
      }
      return {
        ...state,
        unreadCount: Math.max(0, state.unreadCount - 1),
        recentReadIds: appendBoundedIds(state.recentReadIds, [targetId]),
      };
    }

    case 'MARK_ALL_READ_APPLIED': {
      const readAt = action.readAt ?? null;
      const readAtMs = parseTimestampMs(readAt);
      const nextReadAllAtMs =
        readAtMs !== null
          ? state.lastReadAllAtMs !== null
            ? Math.max(state.lastReadAllAtMs, readAtMs)
            : readAtMs
          : state.lastReadAllAtMs;
      const hasUnreadItems = state.items.some(item => !item.isRead);
      const allLoadedIds = state.items.map(i => i.id).filter(Boolean);
      const nextRecentReadIds = appendBoundedIds(state.recentReadIds, allLoadedIds);
      if (
        !hasUnreadItems &&
        state.unreadCount === 0 &&
        nextReadAllAtMs === state.lastReadAllAtMs &&
        nextRecentReadIds === state.recentReadIds
      ) {
        return state;
      }
      return {
        ...state,
        items: hasUnreadItems
          ? state.items.map(item => (item.isRead ? item : { ...item, isRead: true, readAt: item.readAt || readAt }))
          : state.items,
        unreadCount: 0,
        recentReadIds: nextRecentReadIds,
        lastReadAllAtMs: nextReadAllAtMs,
      };
    }

    case 'ACTION_ERROR':
      return {
        ...state,
        error: action.message || 'Unable to update notification status.',
      };

    default:
      return state;
  }
}
