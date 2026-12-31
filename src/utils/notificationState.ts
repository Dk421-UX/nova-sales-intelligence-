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
  groupKey?: string | null;
  isRead: boolean;
  readAt?: string | null;
  metadata?: Record<string, unknown>;
  createdAt?: string;
  intelligence?: {
    smartPriority?: SmartNotificationPriority;
    mandatory?: boolean;
    categoryKey?: ClientNotificationCategory;
    actionLabel?: string;
    whyItMatters?: string;
    validatedSection?: string;
    allowDigest?: boolean;
    timeBucket?: NotificationTimeBucket;
  };
  [key: string]: unknown;
}

export type SmartNotificationPriority = 'CRITICAL' | 'IMPORTANT' | 'INFORMATIONAL' | 'OPTIONAL';
export type ClientNotificationCategory =
  | 'SECURITY'
  | 'PAYMENT'
  | 'BOOKING'
  | 'DOCUMENT'
  | 'PROJECT'
  | 'UPDATE'
  | 'GENERAL';
export type NotificationTimeBucket = 'TODAY' | 'YESTERDAY' | 'EARLIER';

export interface ResolvedClientNotificationMeta {
  smartPriority: SmartNotificationPriority;
  mandatory: boolean;
  categoryKey: ClientNotificationCategory;
  actionLabel: string;
  whyItMatters: string;
  allowDigest: boolean;
}

export interface ClientDigestCard {
  kind: 'DIGEST';
  digestKey: string;
  categoryKey: ClientNotificationCategory;
  timeBucket: NotificationTimeBucket;
  summaryTitle: string;
  summaryBody: string;
  actionLabel: string;
  count: number;
  unreadCount: number;
  latestCreatedAt: string;
  items: CustomerNotificationItem[];
}

export interface ClientSingleNotificationEntry {
  kind: 'SINGLE';
  item: CustomerNotificationItem;
  meta: ResolvedClientNotificationMeta;
  timeBucket: NotificationTimeBucket;
}

export type ClientNotificationDisplayEntry = ClientSingleNotificationEntry | ClientDigestCard;

export interface ClientNotificationTimeSection {
  bucket: NotificationTimeBucket;
  label: string;
  entries: ClientNotificationDisplayEntry[];
}

export function resolveClientNotificationMeta(item: CustomerNotificationItem): ResolvedClientNotificationMeta {
  const srv = item.intelligence;
  const evt = String(item.eventType || '').trim().toUpperCase();
  const rawPrio = String(srv?.smartPriority || item.priority || '').trim().toUpperCase();

  let smartPriority: SmartNotificationPriority = 'INFORMATIONAL';
  if (rawPrio === 'CRITICAL' || rawPrio === 'URGENT') smartPriority = 'CRITICAL';
  else if (rawPrio === 'IMPORTANT' || rawPrio === 'HIGH') smartPriority = 'IMPORTANT';
  else if (rawPrio === 'OPTIONAL' || rawPrio === 'LOW' || /(PROMOTIONAL|OFFER|NEWSLETTER|MARKETING)/.test(evt)) {
    smartPriority = 'OPTIONAL';
  } else if (/(SECURITY_ALERT|PAYMENT_FAILED|PAYMENT_OVERDUE|BOOKING_CANCELLED)/.test(evt)) {
    smartPriority = 'CRITICAL';
  } else if (/(BOOKING_CONFIRMED|BOOKING_UPDATE|DOCUMENT_UPLOADED|DOCUMENT_SHARED|DOCUMENT_REPLACED|PROJECT_MILESTONE|APPOINTMENT_REMINDER)/.test(evt)) {
    smartPriority = 'IMPORTANT';
  }

  let categoryKey: ClientNotificationCategory = srv?.categoryKey || 'UPDATE';
  if (!srv?.categoryKey) {
    if (/(SECURITY|SESSION|TOKEN)/.test(evt)) categoryKey = 'SECURITY';
    else if (/PAYMENT/.test(evt)) categoryKey = 'PAYMENT';
    else if (/DOCUMENT/.test(evt)) categoryKey = 'DOCUMENT';
    else if (/(BOOKING|PURCHASE)/.test(evt)) categoryKey = 'BOOKING';
    else if (/(PROJECT|PROPERTY|LAYOUT)/.test(evt)) categoryKey = 'PROJECT';
    else categoryKey = 'UPDATE';
  }

  const mandatory = Boolean(srv?.mandatory) || smartPriority === 'CRITICAL';
  const actionLabel =
    srv?.actionLabel ||
    (categoryKey === 'SECURITY'
      ? 'Review Security'
      : categoryKey === 'PAYMENT'
        ? 'View Payment'
        : categoryKey === 'DOCUMENT'
          ? 'View Document'
          : categoryKey === 'BOOKING'
            ? 'View Booking'
            : categoryKey === 'PROJECT'
              ? 'View Project'
              : 'View Update');

  const whyItMatters =
    srv?.whyItMatters ||
    (categoryKey === 'DOCUMENT'
      ? 'Available in your private Documents folder.'
      : categoryKey === 'BOOKING'
        ? 'Related to your booking or unit record.'
        : categoryKey === 'PROJECT'
          ? 'Progress or status information on your project.'
          : 'Update from your company team.');

  const allowDigest =
    srv?.allowDigest !== undefined
      ? Boolean(srv.allowDigest) && !mandatory && smartPriority !== 'CRITICAL' && smartPriority !== 'IMPORTANT'
      : !mandatory && smartPriority !== 'CRITICAL' && smartPriority !== 'IMPORTANT';

  return { smartPriority, mandatory, categoryKey, actionLabel, whyItMatters, allowDigest };
}

export function resolveClientTimeBucket(createdAt?: string | null, nowMs: number = Date.now()): NotificationTimeBucket {
  const ts = createdAt ? Date.parse(createdAt) : NaN;
  if (!Number.isFinite(ts)) return 'EARLIER';
  const nowDate = new Date(nowMs);
  const startOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  if (ts >= startOfToday) return 'TODAY';
  if (ts >= startOfYesterday) return 'YESTERDAY';
  return 'EARLIER';
}

export function filterCustomerNotifications(
  items: CustomerNotificationItem[],
  filters: {
    category?: 'ALL' | 'PROJECT' | 'BOOKING' | 'DOCUMENT' | 'UPDATE' | 'SECURITY';
    priority?: 'ALL' | SmartNotificationPriority;
    unreadOnly?: boolean;
  }
): CustomerNotificationItem[] {
  return items.filter(item => {
    if (filters.unreadOnly && item.isRead) return false;
    const meta = resolveClientNotificationMeta(item);
    if (filters.priority && filters.priority !== 'ALL' && meta.smartPriority !== filters.priority) {
      return false;
    }
    if (filters.category && filters.category !== 'ALL') {
      if (filters.category === 'BOOKING') {
        if (meta.categoryKey !== 'BOOKING' && meta.categoryKey !== 'PAYMENT') return false;
      } else if (meta.categoryKey !== filters.category) {
        return false;
      }
    }
    return true;
  });
}

function clientDigestTitle(categoryKey: ClientNotificationCategory, count: number): string {
  switch (categoryKey) {
    case 'PROJECT':
      return `Your project has ${count} new updates`;
    case 'DOCUMENT':
      return `${count} document updates available`;
    case 'BOOKING':
      return `${count} booking activity updates`;
    case 'UPDATE':
      return `${count} new company updates`;
    default:
      return `${count} related notifications`;
  }
}

/**
 * Groups filtered notifications into Today / Yesterday / Earlier sections (view-layer only, zero duplicate DB rows)
 * and optionally collapses >= 2 compatible INFORMATIONAL/OPTIONAL notifications into expandable digest cards.
 * CRITICAL and IMPORTANT notifications are NEVER delayed or grouped.
 */
export function buildClientNotificationSections(
  items: CustomerNotificationItem[],
  options?: { enableDigest?: boolean; nowMs?: number; minGroupSize?: number }
): ClientNotificationTimeSection[] {
  const enableDigest = options?.enableDigest !== false;
  const nowMs = options?.nowMs ?? Date.now();
  const minGroupSize = Math.max(2, options?.minGroupSize ?? 2);

  const enriched = items.map(item => ({
    item,
    meta: resolveClientNotificationMeta(item),
    bucket: resolveClientTimeBucket(item.createdAt, nowMs),
  }));

  const digestBuckets = new Map<
    string,
    { firstIdx: number; categoryKey: ClientNotificationCategory; bucket: NotificationTimeBucket; items: CustomerNotificationItem[]; actionLabel: string }
  >();

  if (enableDigest) {
    enriched.forEach((e, idx) => {
      if (!e.meta.allowDigest) return;
      const key = e.item.groupKey
        ? `grp:${e.item.groupKey}:${e.bucket}`
        : `cat:${e.meta.categoryKey}:${e.bucket}`;
      const cur = digestBuckets.get(key);
      if (cur) {
        cur.items.push(e.item);
      } else {
        digestBuckets.set(key, {
          firstIdx: idx,
          categoryKey: e.meta.categoryKey,
          bucket: e.bucket,
          items: [e.item],
          actionLabel: e.meta.actionLabel,
        });
      }
    });
  }

  const consumedIds = new Set<string>();
  const digestAtIndex = new Map<number, ClientDigestCard>();
  for (const [bKey, grp] of digestBuckets.entries()) {
    if (grp.items.length < minGroupSize) continue;
    for (const it of grp.items) consumedIds.add(it.id);
    const leadId = [...grp.items.map(i => i.id)].sort()[0] || grp.items[0].id;
    digestAtIndex.set(grp.firstIdx, {
      kind: 'DIGEST',
      digestKey: `digest:${bKey}:${leadId}:${grp.items.length}`,
      categoryKey: grp.categoryKey,
      timeBucket: grp.bucket,
      summaryTitle: clientDigestTitle(grp.categoryKey, grp.items.length),
      summaryBody: `Expand to view all ${grp.items.length} individual updates without losing any details.`,
      actionLabel: grp.actionLabel,
      count: grp.items.length,
      unreadCount: grp.items.filter(i => !i.isRead).length,
      latestCreatedAt: String(grp.items[0].createdAt || ''),
      items: grp.items,
    });
  }

  const byBucket: Record<NotificationTimeBucket, ClientNotificationDisplayEntry[]> = {
    TODAY: [],
    YESTERDAY: [],
    EARLIER: [],
  };

  enriched.forEach((e, idx) => {
    const digest = digestAtIndex.get(idx);
    if (digest) {
      byBucket[digest.timeBucket].push(digest);
      return;
    }
    if (consumedIds.has(e.item.id)) return;
    byBucket[e.bucket].push({
      kind: 'SINGLE',
      item: e.item,
      meta: e.meta,
      timeBucket: e.bucket,
    });
  });

  const sections: ClientNotificationTimeSection[] = [];
  if (byBucket.TODAY.length > 0) sections.push({ bucket: 'TODAY', label: 'Today', entries: byBucket.TODAY });
  if (byBucket.YESTERDAY.length > 0) sections.push({ bucket: 'YESTERDAY', label: 'Yesterday', entries: byBucket.YESTERDAY });
  if (byBucket.EARLIER.length > 0) sections.push({ bucket: 'EARLIER', label: 'Earlier', entries: byBucket.EARLIER });
  return sections;
}

export type NotificationTabSyncMessage =
  | { type: 'MARK_READ'; notificationId: string; readAt: string; senderId: string }
  | { type: 'MARK_ALL_READ'; readAt: string; senderId: string };

/**
 * Multi-tab read/unread synchronization via BroadcastChannel with localStorage `storage` event fallback.
 * Scoped strictly to `scopeKey` (never shares state across different customers or organizations).
 */
export function createNotificationTabSyncChannel(
  scopeKey: string,
  onSync: (msg: NotificationTabSyncMessage) => void
): {
  broadcastRead: (notificationId: string, readAt?: string) => void;
  broadcastReadAll: (readAt?: string) => void;
  close: () => void;
} {
  const senderId = `tab_${Math.random().toString(36).slice(2, 10)}`;
  const channelName = `viyaan_notif_sync_v1:${scopeKey}`;
  let bc: BroadcastChannel | null = null;
  let closed = false;

  const handlePayload = (raw: any) => {
    if (closed || !raw || typeof raw !== 'object' || raw.senderId === senderId) return;
    if (raw.type === 'MARK_READ' && typeof raw.notificationId === 'string') {
      onSync({
        type: 'MARK_READ',
        notificationId: raw.notificationId,
        readAt: typeof raw.readAt === 'string' ? raw.readAt : new Date().toISOString(),
        senderId: String(raw.senderId || ''),
      });
    } else if (raw.type === 'MARK_ALL_READ') {
      onSync({
        type: 'MARK_ALL_READ',
        readAt: typeof raw.readAt === 'string' ? raw.readAt : new Date().toISOString(),
        senderId: String(raw.senderId || ''),
      });
    }
  };

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      bc = new BroadcastChannel(channelName);
      bc.onmessage = ev => handlePayload(ev.data);
    } catch {
      bc = null;
    }
  }

  const onStorage = (ev: StorageEvent) => {
    if (ev.key !== channelName || !ev.newValue) return;
    try {
      handlePayload(JSON.parse(ev.newValue));
    } catch {}
  };

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage);
  }

  const post = (msg: NotificationTabSyncMessage) => {
    if (closed) return;
    if (bc) {
      try {
        bc.postMessage(msg);
      } catch {}
    }
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(channelName, JSON.stringify(msg));
        window.localStorage.removeItem(channelName);
      }
    } catch {}
  };

  return {
    broadcastRead(notificationId: string, readAt = new Date().toISOString()) {
      post({ type: 'MARK_READ', notificationId, readAt, senderId });
    },
    broadcastReadAll(readAt = new Date().toISOString()) {
      post({ type: 'MARK_ALL_READ', readAt, senderId });
    },
    close() {
      closed = true;
      if (bc) {
        try {
          bc.close();
        } catch {}
        bc = null;
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('storage', onStorage);
      }
    },
  };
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
