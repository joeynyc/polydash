import {
  WS_INCREMENTAL_PROTOCOL_VERSION,
  type ActivityEvent,
  type ClusterSnapshot,
  type WsProtocolVersion,
  type WsResyncReason,
  type WsResyncRequestMessage,
} from '../../../shared/types.ts';
import {
  WS_PROTOCOL_QUERY_PARAM,
  applyClusterSnapshotDelta,
  createWsResyncRequestMessage,
  isValidClusterSnapshot,
  isWsSnapshotDeltaMessage,
  isWsSnapshotFullMessage,
} from '../../../shared/wsDelta.ts';

export const DEFAULT_POLL_INTERVAL_MS = 2500;
export const DEFAULT_RESYNC_THROTTLE_MS = 1500;
/** A large first snapshot can take this long to arrive on a slow link; HTTP polling covers the wait. */
export const WS_FIRST_SNAPSHOT_TIMEOUT_MS = 60_000;
const MAX_ACTIVITY_EVENTS = 120;

export interface WsLocationLike {
  protocol: string;
  host: string;
}

export interface BuildWsUrlOptions {
  ticket?: string;
  protocolVersion?: WsProtocolVersion;
}

/**
 * Builds the WebSocket endpoint URL, opting into incremental protocol v3 by default
 * via `?protocol=3` alongside any single-use read-auth `ticket`. Servers that do not
 * know v3 answer with legacy full snapshots, which `applyWsLegacySnapshot` accepts.
 */
export function buildClusterWsUrl(
  location: WsLocationLike,
  options?: BuildWsUrlOptions,
): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = `${proto}//${location.host}/ws`;
  const params = new URLSearchParams();
  const protocolVersion =
    options?.protocolVersion ?? WS_INCREMENTAL_PROTOCOL_VERSION;

  if (protocolVersion === WS_INCREMENTAL_PROTOCOL_VERSION) {
    params.set(WS_PROTOCOL_QUERY_PARAM, String(WS_INCREMENTAL_PROTOCOL_VERSION));
  }
  if (options?.ticket) {
    params.set('ticket', options.ticket);
  }

  const query = params.toString();
  return query.length > 0 ? `${base}?${query}` : base;
}

export interface WsStreamAnchor {
  streamId: string;
  seq: number;
  snapshot: ClusterSnapshot;
}

export interface ClusterStreamState {
  /** Unfiltered snapshot currently displayed to the UI (from HTTP or WS). */
  visibleSnapshot: ClusterSnapshot | null;
  /** Highest generatedAt published to visibleSnapshot (0 if none yet). */
  visibleGeneratedAt: number;
  /** Timestamp (ms) when visibleSnapshot was last genuinely advanced (drives UI freshness). */
  lastReceivedAt: number | null;
  /** Timestamp (ms) of the last genuinely newer snapshot accepted from HTTP or WS. */
  lastAcceptedSnapshotAt: number;
  /** Timestamp (ms) of the last valid WS snapshot/delta that established or advanced live WS sync. */
  lastWsSnapshotAt: number;
  /** True once the active WS connection has accepted a valid, non-older snapshot frame. */
  wsHasValidSnapshot: boolean;
  /** Latest known server poll interval in ms. */
  pollIntervalMs: number;
  /**
   * Canonical WS stream anchor. Strictly separated from HTTP snapshots,
   * activity-event mutations, and client-side vendor filtering so deltas always
   * apply against the exact server-anchored base snapshot.
   */
  wsStream: WsStreamAnchor | null;
  /** True after a gap/mismatch/corrupt WS frame while awaiting a full recovery snapshot. */
  awaitingResync: boolean;
  /** Timestamp (ms) when the last in-band resync request was emitted on this socket. */
  lastResyncSentAt: number;
}

export type WsFrameRejectReason =
  | 'invalid-payload'
  | 'stale-snapshot'
  | 'duplicate'
  | 'out-of-order'
  | 'missing-base'
  | 'stream-mismatch'
  | 'gap'
  | 'apply-error';

export interface ClusterStreamTransition {
  state: ClusterStreamState;
  /** True when the frame/snapshot was accepted; false when rejected/ignored. */
  accepted: boolean;
  /** True when `state.visibleSnapshot` changed and UI state should update. */
  visibleChanged: boolean;
  /** True when `state.lastReceivedAt` advanced. Rejected/stale frames ALWAYS set this to false. */
  freshnessAdvanced: boolean;
  /** True when WS connection state should promote to `"live"` and reset retry backoff. */
  promoteLive: boolean;
  /** Reason code when rejected, otherwise `null`. */
  rejectReason: WsFrameRejectReason | null;
  /** Non-null when the client should send an in-band resync frame over the open WS. */
  resyncMessage: WsResyncRequestMessage | null;
}

export interface StreamApplyOptions {
  resyncThrottleMs?: number;
}

export function createInitialClusterStreamState(
  pollIntervalMs: number = DEFAULT_POLL_INTERVAL_MS,
): ClusterStreamState {
  return {
    visibleSnapshot: null,
    visibleGeneratedAt: 0,
    lastReceivedAt: null,
    lastAcceptedSnapshotAt: 0,
    lastWsSnapshotAt: 0,
    wsHasValidSnapshot: false,
    pollIntervalMs:
      Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
        ? pollIntervalMs
        : DEFAULT_POLL_INTERVAL_MS,
    wsStream: null,
    awaitingResync: false,
    lastResyncSentAt: 0,
  };
}

/**
 * Resets per-socket WS incremental state on close, reconnect, or React StrictMode
 * cleanup while preserving the last visible snapshot so the UI does not flash blank.
 */
export function resetWsConnectionState(
  state: ClusterStreamState,
): ClusterStreamState {
  if (
    !state.wsHasValidSnapshot &&
    state.lastWsSnapshotAt === 0 &&
    state.wsStream === null &&
    !state.awaitingResync &&
    state.lastResyncSentAt === 0
  ) {
    return state;
  }
  return {
    ...state,
    wsHasValidSnapshot: false,
    lastWsSnapshotAt: 0,
    wsStream: null,
    awaitingResync: false,
    lastResyncSentAt: 0,
  };
}

/**
 * True when an open socket has gone too long without an accepted snapshot and should be
 * recycled. Browsers do not report partly received frames, so a socket still waiting for
 * its first snapshot gets longer: recycling it would restart the same download.
 */
export function isWsSnapshotStalled(
  state: ClusterStreamState,
  openedAt: number,
  nowMs: number,
): boolean {
  const thresholdMs = Math.max(10_000, state.pollIntervalMs * 3.5);
  if (state.lastWsSnapshotAt > 0) {
    return nowMs - state.lastWsSnapshotAt > thresholdMs;
  }
  return (
    openedAt > 0 &&
    nowMs - openedAt > Math.max(thresholdMs, WS_FIRST_SNAPSHOT_TIMEOUT_MS)
  );
}

function rejectedTransition(
  state: ClusterStreamState,
  rejectReason: WsFrameRejectReason,
): ClusterStreamTransition {
  return {
    state,
    accepted: false,
    visibleChanged: false,
    freshnessAdvanced: false,
    promoteLive: false,
    rejectReason,
    resyncMessage: null,
  };
}

function rejectAndRequestResync(
  state: ClusterStreamState,
  rejectReason: WsFrameRejectReason,
  resyncReason: WsResyncReason,
  nowMs: number,
  options?: StreamApplyOptions,
): ClusterStreamTransition {
  const throttleMs = options?.resyncThrottleMs ?? DEFAULT_RESYNC_THROTTLE_MS;
  const shouldSend =
    !state.awaitingResync ||
    state.lastResyncSentAt <= 0 ||
    nowMs - state.lastResyncSentAt >= throttleMs;

  const nextState: ClusterStreamState = {
    ...state,
    awaitingResync: true,
    lastResyncSentAt: shouldSend ? nowMs : state.lastResyncSentAt,
  };

  const resyncMessage = shouldSend
    ? createWsResyncRequestMessage({
        ...(state.wsStream
          ? { streamId: state.wsStream.streamId, lastSeq: state.wsStream.seq }
          : {}),
        reason: resyncReason,
      })
    : null;

  return {
    state: nextState,
    accepted: false,
    visibleChanged: false,
    freshnessAdvanced: false,
    promoteLive: false,
    rejectReason,
    resyncMessage,
  };
}

function resolvePollInterval(
  current: number,
  incoming: number,
): number {
  return typeof incoming === 'number' && Number.isFinite(incoming) && incoming > 0
    ? incoming
    : current;
}

/**
 * Applies an HTTP `/api/snapshot` response to the visible snapshot without
 * mutating the WS incremental stream anchor (`wsStream`).
 */
export function applyHttpSnapshot(
  state: ClusterStreamState,
  data: unknown,
  nowMs: number,
): ClusterStreamTransition {
  if (!isValidClusterSnapshot(data)) {
    return rejectedTransition(state, 'invalid-payload');
  }

  const gen = data.generatedAt;
  if (state.visibleGeneratedAt > 0 && gen <= state.visibleGeneratedAt) {
    return rejectedTransition(state, 'stale-snapshot');
  }

  const nextState: ClusterStreamState = {
    ...state,
    visibleSnapshot: data,
    visibleGeneratedAt: gen,
    lastReceivedAt: nowMs,
    lastAcceptedSnapshotAt: nowMs,
    pollIntervalMs: resolvePollInterval(state.pollIntervalMs, data.pollIntervalMs),
  };

  return {
    state: nextState,
    accepted: true,
    visibleChanged: true,
    freshnessAdvanced: true,
    promoteLive: false,
    rejectReason: null,
    resyncMessage: null,
  };
}

/**
 * Applies a live WS `activity` event to `visibleSnapshot.activity` only.
 * Never mutates `wsStream.snapshot` and never advances snapshot freshness.
 */
export function applyWsActivityEvent(
  state: ClusterStreamState,
  event: ActivityEvent,
): ClusterStreamTransition {
  if (
    !state.visibleSnapshot ||
    !event ||
    typeof event !== 'object' ||
    typeof event.id !== 'string' ||
    event.id.length === 0 ||
    typeof event.ts !== 'number' ||
    !Number.isFinite(event.ts) ||
    typeof event.message !== 'string'
  ) {
    return rejectedTransition(state, 'invalid-payload');
  }

  const deduped = state.visibleSnapshot.activity.filter((a) => a.id !== event.id);
  const nextVisible: ClusterSnapshot = {
    ...state.visibleSnapshot,
    activity: [event, ...deduped].slice(0, MAX_ACTIVITY_EVENTS),
  };

  return {
    state: {
      ...state,
      visibleSnapshot: nextVisible,
    },
    accepted: true,
    visibleChanged: true,
    freshnessAdvanced: false,
    promoteLive: false,
    rejectReason: null,
    resyncMessage: null,
  };
}

/**
 * Applies a legacy protocol v1 `{ type: "snapshot", data }` WS message.
 * Preserves backward compatibility if connected to a v1 server.
 */
export function applyWsLegacySnapshot(
  state: ClusterStreamState,
  data: unknown,
  nowMs: number,
): ClusterStreamTransition {
  if (!isValidClusterSnapshot(data)) {
    return rejectedTransition(state, 'invalid-payload');
  }

  const gen = data.generatedAt;
  if (state.visibleGeneratedAt > 0) {
    if (gen < state.visibleGeneratedAt) {
      return rejectedTransition(state, 'stale-snapshot');
    }
    if (gen === state.visibleGeneratedAt && state.wsHasValidSnapshot) {
      return rejectedTransition(state, 'duplicate');
    }
  }

  const isStrictlyNewer =
    state.visibleSnapshot === null || gen > state.visibleGeneratedAt;

  const nextState: ClusterStreamState = {
    ...state,
    visibleSnapshot: data,
    visibleGeneratedAt: Math.max(state.visibleGeneratedAt, gen),
    lastReceivedAt: isStrictlyNewer ? nowMs : state.lastReceivedAt,
    lastAcceptedSnapshotAt: isStrictlyNewer ? nowMs : state.lastAcceptedSnapshotAt,
    lastWsSnapshotAt: nowMs,
    wsHasValidSnapshot: true,
    pollIntervalMs: resolvePollInterval(state.pollIntervalMs, data.pollIntervalMs),
    wsStream: null,
    awaitingResync: false,
    lastResyncSentAt: 0,
  };

  return {
    state: nextState,
    accepted: true,
    visibleChanged: true,
    freshnessAdvanced: isStrictlyNewer,
    promoteLive: true,
    rejectReason: null,
    resyncMessage: null,
  };
}

/**
 * Applies a validated `snapshot_full` frame.
 * Handles initial sync, recovery after resync, server restart (`streamId` change),
 * and HTTP-ahead-of-WS separation without advancing freshness on stale/duplicate frames.
 */
export function applyWsSnapshotFull(
  state: ClusterStreamState,
  msg: unknown,
  nowMs: number,
  options?: StreamApplyOptions,
): ClusterStreamTransition {
  if (!isWsSnapshotFullMessage(msg)) {
    return rejectAndRequestResync(
      state,
      'invalid-payload',
      'apply-error',
      nowMs,
      options,
    );
  }

  const { streamId, seq, data } = msg;
  const prevStream = state.wsStream;
  const sameStream = prevStream !== null && prevStream.streamId === streamId;

  if (sameStream && seq < prevStream.seq) {
    return rejectedTransition(state, 'out-of-order');
  }

  if (sameStream && seq === prevStream.seq) {
    if (!state.awaitingResync) {
      return rejectedTransition(state, 'duplicate');
    }
    // Recovery full frame confirming the same seq we already held: clear awaitingResync
    // and restore the exact anchor, but never advance freshness since no new data arrived.
    const restoredState: ClusterStreamState = {
      ...state,
      wsStream: { streamId, seq, snapshot: data },
      awaitingResync: false,
      lastResyncSentAt: 0,
    };
    return {
      state: restoredState,
      accepted: true,
      visibleChanged: false,
      freshnessAdvanced: false,
      promoteLive: false,
      rejectReason: null,
      resyncMessage: null,
    };
  }

  // New stream (initial connect or server restart) OR same stream with strictly higher seq.
  const nextWsStream: WsStreamAnchor = { streamId, seq, snapshot: data };
  const gen = data.generatedAt;
  const isNewerStreamSeq = sameStream && seq > prevStream.seq;
  const isStreamRestart = prevStream !== null && !sameStream;

  // HTTP refresh may be strictly ahead of a mid-tick WS join (or recovery frame).
  // Keep the WS stream anchored so the next delta applies cleanly, without regressing
  // the visible snapshot or advancing freshness.
  if (state.visibleGeneratedAt > 0 && gen < state.visibleGeneratedAt) {
    return {
      state: {
        ...state,
        wsStream: nextWsStream,
        awaitingResync: false,
        lastResyncSentAt: 0,
      },
      accepted: true,
      visibleChanged: false,
      freshnessAdvanced: false,
      promoteLive: false,
      rejectReason: null,
      resyncMessage: null,
    };
  }

  const isStrictlyNewerGen =
    state.visibleSnapshot === null || gen > state.visibleGeneratedAt;
  const freshnessAdvanced = isStrictlyNewerGen;
  const shouldUpdateVisible =
    isStrictlyNewerGen ||
    isNewerStreamSeq ||
    isStreamRestart ||
    !state.wsHasValidSnapshot;

  const nextState: ClusterStreamState = {
    ...state,
    visibleSnapshot: shouldUpdateVisible ? data : state.visibleSnapshot,
    visibleGeneratedAt: Math.max(state.visibleGeneratedAt, gen),
    lastReceivedAt: freshnessAdvanced ? nowMs : state.lastReceivedAt,
    lastAcceptedSnapshotAt: freshnessAdvanced
      ? nowMs
      : state.lastAcceptedSnapshotAt,
    lastWsSnapshotAt: nowMs,
    wsHasValidSnapshot: true,
    pollIntervalMs: resolvePollInterval(state.pollIntervalMs, data.pollIntervalMs),
    wsStream: nextWsStream,
    awaitingResync: false,
    lastResyncSentAt: 0,
  };

  return {
    state: nextState,
    accepted: true,
    visibleChanged: shouldUpdateVisible,
    freshnessAdvanced,
    promoteLive: true,
    rejectReason: null,
    resyncMessage: null,
  };
}

/**
 * Applies a `snapshot_delta` frame strictly onto `state.wsStream.snapshot`.
 * Validates streamId, seq/baseSeq continuity, and structural reconstruction.
 * Rejected frames NEVER advance freshness and trigger throttled in-band resync
 * whenever the stream cannot continue from its current base.
 */
export function applyWsSnapshotDelta(
  state: ClusterStreamState,
  msg: unknown,
  nowMs: number,
  options?: StreamApplyOptions,
): ClusterStreamTransition {
  if (!isWsSnapshotDeltaMessage(msg)) {
    return rejectAndRequestResync(
      state,
      'invalid-payload',
      'apply-error',
      nowMs,
      options,
    );
  }

  const { streamId, seq, baseSeq, data } = msg;
  const prevStream = state.wsStream;

  if (prevStream === null) {
    return rejectAndRequestResync(
      state,
      'missing-base',
      'missing-base',
      nowMs,
      options,
    );
  }

  if (streamId !== prevStream.streamId) {
    return rejectAndRequestResync(
      state,
      'stream-mismatch',
      'stream-mismatch',
      nowMs,
      options,
    );
  }

  if (seq <= prevStream.seq) {
    // Duplicate or stale out-of-order delta on the active stream: ignore silently
    // without resync and without advancing freshness.
    return rejectedTransition(
      state,
      seq === prevStream.seq ? 'duplicate' : 'out-of-order',
    );
  }

  if (baseSeq !== prevStream.seq || seq !== baseSeq + 1) {
    const isGap = baseSeq > prevStream.seq || seq > baseSeq + 1;
    return rejectAndRequestResync(
      state,
      isGap ? 'gap' : 'out-of-order',
      isGap ? 'gap' : 'out-of-order',
      nowMs,
      options,
    );
  }

  const applied = applyClusterSnapshotDelta(prevStream.snapshot, data);
  if (!applied.ok) {
    return rejectAndRequestResync(
      state,
      'apply-error',
      'apply-error',
      nowMs,
      options,
    );
  }

  const reconstructed = applied.snapshot;
  const nextWsStream: WsStreamAnchor = {
    streamId,
    seq,
    snapshot: reconstructed,
  };
  const gen = reconstructed.generatedAt;

  // If HTTP refresh is strictly ahead of this WS tick, advance the WS stream base
  // silently so subsequent ticks stay aligned, without regressing visible UI or
  // advancing freshness.
  if (state.visibleGeneratedAt > 0 && gen < state.visibleGeneratedAt) {
    return {
      state: {
        ...state,
        wsStream: nextWsStream,
        awaitingResync: false,
        lastResyncSentAt: 0,
      },
      accepted: true,
      visibleChanged: false,
      freshnessAdvanced: false,
      promoteLive: false,
      rejectReason: null,
      resyncMessage: null,
    };
  }

  const isStrictlyNewerGen =
    state.visibleSnapshot === null || gen > state.visibleGeneratedAt;

  const nextState: ClusterStreamState = {
    ...state,
    visibleSnapshot: reconstructed,
    visibleGeneratedAt: Math.max(state.visibleGeneratedAt, gen),
    lastReceivedAt: isStrictlyNewerGen ? nowMs : state.lastReceivedAt,
    lastAcceptedSnapshotAt: isStrictlyNewerGen
      ? nowMs
      : state.lastAcceptedSnapshotAt,
    lastWsSnapshotAt: nowMs,
    wsHasValidSnapshot: true,
    pollIntervalMs: resolvePollInterval(
      state.pollIntervalMs,
      reconstructed.pollIntervalMs,
    ),
    wsStream: nextWsStream,
    awaitingResync: false,
    lastResyncSentAt: 0,
  };

  return {
    state: nextState,
    accepted: true,
    visibleChanged: true,
    freshnessAdvanced: isStrictlyNewerGen,
    promoteLive: true,
    rejectReason: null,
    resyncMessage: null,
  };
}

/**
 * Dispatches any parsed WS message from the server (`snapshot_full`, `snapshot_delta`,
 * legacy `snapshot`, or `activity`) through the client stream state machine.
 * Unknown or non-state messages (`ping`, `pong`, etc.) leave state unchanged.
 */
export function applyWsMessage(
  state: ClusterStreamState,
  rawMsg: unknown,
  nowMs: number,
  options?: StreamApplyOptions,
): ClusterStreamTransition {
  if (!rawMsg || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) {
    return rejectedTransition(state, 'invalid-payload');
  }

  const msg = rawMsg as { type?: unknown; data?: unknown };
  switch (msg.type) {
    case 'snapshot_full':
      return applyWsSnapshotFull(state, rawMsg, nowMs, options);
    case 'snapshot_delta':
      return applyWsSnapshotDelta(state, rawMsg, nowMs, options);
    case 'snapshot':
      return applyWsLegacySnapshot(state, msg.data, nowMs);
    case 'activity':
      return applyWsActivityEvent(state, msg.data as ActivityEvent);
    default:
      return rejectedTransition(state, 'invalid-payload');
  }
}
