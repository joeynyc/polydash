import crypto from "node:crypto";
import {
  WS_INCREMENTAL_PROTOCOL_VERSION,
  type ActivityEvent,
  type ClusterSnapshot,
  type WsMessage,
  type WsProtocolVersion,
  type WsResyncRequestMessage,
} from "../shared/types.ts";
import {
  applyClusterSnapshotDelta,
  createWsSnapshotDeltaMessage,
  createWsSnapshotFullMessage,
  diffClusterSnapshot,
  isJsonRoundTripOf,
} from "../shared/wsDelta.ts";

export const WS_OPEN_READY_STATE = 1;
export const DEFAULT_WS_MAX_BUFFERED_BYTES = 512 * 1024;

export interface WsClientSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(
    data: Buffer,
    options: { binary: false },
    cb: (err?: Error) => void,
  ): void;
}

export interface WsSnapshotBroadcasterOptions<
  TSocket extends WsClientSocket = WsClientSocket,
> {
  /** Provides a snapshot for legacy client connects or lazy initial stream seeding before first broadcast. */
  getFallbackSnapshot: () => ClusterSnapshot;
  /** Optional deterministic streamId override (defaults to a random UUID per stream lifetime). */
  streamId?: string;
  /** Drop threshold matching WS_MAX_BUFFERED_BYTES (defaults to 512 KiB). */
  maxBufferedBytes?: number;
  /** Optional per-send authorization guard (e.g. session expiry/revocation). */
  isClientAuthorized?: (ws: TSocket) => boolean;
  /** Optional send error logger. */
  onSendError?: (err: Error, ws: TSocket) => void;
  /** Optional clock override for timestamps and resync throttling (defaults to Date.now). */
  nowFn?: () => number;
  /** Optional per-client resync rate cap per 1000ms window (0 = unlimited, default 0). */
  maxResyncsPerSec?: number;
}

export interface WsClientStateSummary {
  protocol: WsProtocolVersion;
  syncedSeq: number | null;
  needsFullSnapshot: boolean;
}

export interface WsBroadcastStats {
  streamId: string;
  seq: number;
  baseSeq: number | null;
  legacySent: number;
  legacyDropped: number;
  deltaSent: number;
  deltaDropped: number;
  fullRecoverySent: number;
  fullRecoveryDropped: number;
  legacyBytes: number;
  deltaBytes: number;
  fullBytes: number;
}

interface InternalClientState {
  protocol: WsProtocolVersion;
  syncedSeq: number | null;
  needsFullSnapshot: boolean;
  sendEpoch: number;
  lastFullSendEpoch: number;
  /** Uncompressed size of a `snapshot_full` not yet handed to the OS; 0 when there is none. */
  fullBytesInFlight: number;
  resyncWindowMs: number[];
}

/** Encodes a message once, so every client shares the same bytes. */
function encodeFrame(msg: WsMessage): Buffer {
  return Buffer.from(JSON.stringify(msg));
}

/**
 * Manages legacy (protocol 1) and incremental (protocol 3) WebSocket clients.
 *
 * Canonical stream invariant:
 * - Versioned clients share a single canonical `(streamId, canonicalSeq, canonicalSnapshot)`
 *   anchor updated only on `broadcastSnapshot()` (lazily seeded at `seq=1` from
 *   `getFallbackSnapshot()` if one connects before the first broadcast).
 * - Mid-tick connections and resync requests receive `snapshot_full` for
 *   `(canonicalSeq, canonicalSnapshot)` so the next broadcast delta (`baseSeq === canonicalSeq`)
 *   always matches the exact baseline delivered to the client.
 * - Slow-consumer backpressure drops or send failures mark the affected client
 *   `needsFullSnapshot = true` so a later broadcast recovers it with `snapshot_full`
 *   instead of sending a delta whose `baseSeq` was skipped.
 * - A client has at most one `snapshot_full` in flight, and that frame does not count
 *   against its backlog limit. A full frame larger than the limit therefore cannot
 *   cause a drop by itself, and a stalled client never buffers more than one full
 *   frame, `maxBufferedBytes` of later frames, and the frame that crossed the limit.
 * - Deltas are computed against `mirror`, the snapshot as clients hold it, which is built
 *   only from sent JSON. Changing a snapshot after it was published cannot desync anyone.
 *   Every delta is applied to the mirror and compared with the new snapshot before it is
 *   sent; if they differ, clients get `snapshot_full` instead.
 */
export class WsSnapshotBroadcaster<
  TSocket extends WsClientSocket = WsClientSocket,
> {
  private readonly streamId: string;
  private readonly getFallbackSnapshot: () => ClusterSnapshot;
  private readonly maxBufferedBytes: number;
  private readonly isClientAuthorized?: (ws: TSocket) => boolean;
  private readonly onSendError?: (err: Error, ws: TSocket) => void;
  private readonly nowFn: () => number;
  private readonly maxResyncsPerSec: number;

  private readonly clients = new Map<TSocket, InternalClientState>();
  private canonicalSeq = 0;
  private canonicalSnapshot: ClusterSnapshot | null = null;
  /** `snapshot_full` for `canonicalSeq`, once someone needed it. */
  private canonicalFrame: Buffer | null = null;
  /** What delta clients hold at `canonicalSeq`; null when no delta was sent for it. */
  private mirror: ClusterSnapshot | null = null;

  constructor(options: WsSnapshotBroadcasterOptions<TSocket>) {
    this.getFallbackSnapshot = options.getFallbackSnapshot;
    this.streamId =
      typeof options.streamId === "string" && options.streamId.length > 0
        ? options.streamId
        : crypto.randomUUID();
    this.maxBufferedBytes =
      options.maxBufferedBytes ?? DEFAULT_WS_MAX_BUFFERED_BYTES;
    this.isClientAuthorized = options.isClientAuthorized;
    this.onSendError = options.onSendError;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.maxResyncsPerSec = Math.max(0, options.maxResyncsPerSec ?? 0);
  }

  getStreamId(): string {
    return this.streamId;
  }

  getCanonicalSeq(): number {
    return this.canonicalSeq;
  }

  getCanonicalSnapshot(): ClusterSnapshot | null {
    return this.canonicalSnapshot;
  }

  getClientCount(): number {
    return this.clients.size;
  }

  getClientState(ws: TSocket): WsClientStateSummary | null {
    const state = this.clients.get(ws);
    if (!state) return null;
    return {
      protocol: state.protocol,
      syncedSeq: state.syncedSeq,
      needsFullSnapshot: state.needsFullSnapshot,
    };
  }

  private isAuthorized(ws: TSocket): boolean {
    if (!this.isClientAuthorized) return true;
    return this.isClientAuthorized(ws);
  }

  private ensureCanonicalSeeded(): ClusterSnapshot {
    if (this.canonicalSnapshot === null) {
      this.canonicalSnapshot = this.getFallbackSnapshot();
      this.canonicalSeq = 1;
    }
    return this.canonicalSnapshot;
  }

  private getCanonicalFrame(): Buffer {
    if (this.canonicalFrame === null) {
      const snap = this.mirror ?? this.ensureCanonicalSeeded();
      this.canonicalFrame = encodeFrame(
        createWsSnapshotFullMessage(this.streamId, this.canonicalSeq, snap),
      );
    }
    return this.canonicalFrame;
  }

  /** Encodes the delta from `base` to the canonical snapshot, or null if it fails its check. */
  private encodeCheckedDelta(
    base: ClusterSnapshot,
    snapshot: ClusterSnapshot,
  ): Buffer | null {
    const json = JSON.stringify(
      createWsSnapshotDeltaMessage(
        this.streamId,
        this.canonicalSeq,
        this.canonicalSeq - 1,
        diffClusterSnapshot(base, snapshot),
      ),
    );
    const applied = applyClusterSnapshotDelta(base, JSON.parse(json).data);
    if (!applied.ok || !isJsonRoundTripOf(applied.snapshot, snapshot)) {
      console.warn("[ws] Snapshot delta failed its check; sending full snapshots");
      return null;
    }
    this.mirror = applied.snapshot;
    return Buffer.from(json);
  }

  private trySendRaw(ws: TSocket, frame: Buffer): boolean {
    if (ws.readyState !== WS_OPEN_READY_STATE) return false;
    if (ws.bufferedAmount >= this.maxBufferedBytes) {
      // Drop frame for slow consumer to avoid unbounded memory growth
      return false;
    }
    let syncCallbackError = false;
    try {
      ws.send(frame, { binary: false }, (err) => {
        if (err) {
          syncCallbackError = true;
          this.onSendError?.(err, ws);
        }
      });
    } catch (err) {
      this.onSendError?.(
        err instanceof Error ? err : new Error(String(err)),
        ws,
      );
      return false;
    }
    return !syncCallbackError;
  }

  /** Sends a stream frame for `canonicalSeq`. */
  private trySendStream(
    ws: TSocket,
    state: InternalClientState,
    frame: Buffer,
    isFull: boolean,
  ): boolean {
    if (ws.readyState !== WS_OPEN_READY_STATE) {
      state.needsFullSnapshot = true;
      state.syncedSeq = null;
      return false;
    }
    if (
      (isFull && state.fullBytesInFlight > 0) ||
      ws.bufferedAmount >= this.maxBufferedBytes + state.fullBytesInFlight
    ) {
      // Slow consumer: drop frame and force full recovery on next broadcast once drained
      state.needsFullSnapshot = true;
      state.syncedSeq = null;
      return false;
    }

    const epoch = ++state.sendEpoch;
    let syncCallbackError = false;
    state.syncedSeq = this.canonicalSeq;
    if (isFull) {
      state.needsFullSnapshot = false;
      state.lastFullSendEpoch = epoch;
      state.fullBytesInFlight = frame.length;
    }

    try {
      ws.send(frame, { binary: false }, (err) => {
        if (isFull) state.fullBytesInFlight = 0;
        if (err) {
          syncCallbackError = true;
          if (state.lastFullSendEpoch <= epoch) {
            state.needsFullSnapshot = true;
            state.syncedSeq = null;
          }
          this.onSendError?.(err, ws);
        }
      });
    } catch (err) {
      if (isFull) state.fullBytesInFlight = 0;
      state.needsFullSnapshot = true;
      state.syncedSeq = null;
      this.onSendError?.(
        err instanceof Error ? err : new Error(String(err)),
        ws,
      );
      return false;
    }

    return !syncCallbackError;
  }

  /**
   * Registers a connected client and immediately transmits its initial snapshot frame.
   */
  addClient(ws: TSocket, protocol: WsProtocolVersion): boolean {
    const state: InternalClientState = {
      protocol,
      syncedSeq: null,
      needsFullSnapshot: protocol === WS_INCREMENTAL_PROTOCOL_VERSION,
      sendEpoch: 0,
      lastFullSendEpoch: 0,
      fullBytesInFlight: 0,
      resyncWindowMs: [],
    };
    this.clients.set(ws, state);

    if (!this.isAuthorized(ws)) {
      this.clients.delete(ws);
      return false;
    }

    if (protocol === WS_INCREMENTAL_PROTOCOL_VERSION) {
      return this.trySendStream(ws, state, this.getCanonicalFrame(), true);
    }

    const initial: WsMessage = {
      type: "snapshot",
      data: this.getFallbackSnapshot(),
    };
    return this.trySendRaw(ws, encodeFrame(initial));
  }

  removeClient(ws: TSocket): void {
    this.clients.delete(ws);
  }

  /**
   * Handles an in-band resync request by sending `snapshot_full` for the current
   * canonical stream state (subject to authorization, backpressure, and optional rate cap).
   * Ignored while a full frame is still in flight, because that frame is the recovery.
   */
  handleResync(ws: TSocket, _msg?: WsResyncRequestMessage): boolean {
    const state = this.clients.get(ws);
    if (!state || state.protocol !== WS_INCREMENTAL_PROTOCOL_VERSION) {
      return false;
    }
    if (!this.isAuthorized(ws) || state.fullBytesInFlight > 0) {
      return false;
    }

    if (this.maxResyncsPerSec > 0) {
      const now = this.nowFn();
      const cutoff = now - 1000;
      while (
        state.resyncWindowMs.length > 0 &&
        state.resyncWindowMs[0] <= cutoff
      ) {
        state.resyncWindowMs.shift();
      }
      if (state.resyncWindowMs.length >= this.maxResyncsPerSec) {
        // Rate-limited right now: still ensure the next broadcast sends a full recovery snapshot.
        state.needsFullSnapshot = true;
        state.syncedSeq = null;
        return false;
      }
      state.resyncWindowMs.push(now);
    }

    state.needsFullSnapshot = true;
    state.syncedSeq = null;
    return this.trySendStream(ws, state, this.getCanonicalFrame(), true);
  }

  /**
   * Advances the canonical stream state to `snapshot` and broadcasts O(1)-serialized
   * legacy full snapshots, incremental deltas, and recovery full snapshots.
   */
  broadcastSnapshot(snapshot: ClusterSnapshot): WsBroadcastStats {
    const hadSnapshot = this.canonicalSnapshot !== null;
    const prevFrame = this.canonicalFrame;
    const prevMirror = this.mirror;
    const prevSeq = this.canonicalSeq;
    const nextSeq = prevSeq + 1;

    this.canonicalSeq = nextSeq;
    this.canonicalSnapshot = snapshot;
    this.canonicalFrame = null;
    this.mirror = null;

    let legacySent = 0;
    let legacyDropped = 0;
    let deltaSent = 0;
    let deltaDropped = 0;
    let fullRecoverySent = 0;
    let fullRecoveryDropped = 0;

    let legacyFrame: Buffer | null = null;
    let deltaFrame: Buffer | null | undefined;
    let fullFrame: Buffer | null = null;

    if (this.clients.size > 0) {
      for (const [ws, state] of this.clients.entries()) {
        if (!this.isAuthorized(ws)) {
          continue;
        }

        if (state.protocol !== WS_INCREMENTAL_PROTOCOL_VERSION) {
          // Open tabs of the retired protocol 2 get every other tick. Full frames are
          // costly to compress, and those tabs allow at least 3.5 ticks between frames.
          if (state.protocol === 2 && nextSeq % 2 === 0) continue;
          legacyFrame ??= encodeFrame({ type: "snapshot", data: snapshot });
          if (this.trySendRaw(ws, legacyFrame)) {
            legacySent += 1;
          } else {
            legacyDropped += 1;
          }
          continue;
        }

        const isSynced =
          !state.needsFullSnapshot && state.syncedSeq === prevSeq;
        if (isSynced && deltaFrame === undefined) {
          // A client synced at `prevSeq` got that tick as a delta or as a full frame.
          const base =
            prevMirror ?? JSON.parse(prevFrame!.toString("utf8")).data;
          deltaFrame = this.encodeCheckedDelta(base, snapshot);
        }

        if (isSynced && deltaFrame) {
          if (this.trySendStream(ws, state, deltaFrame, false)) {
            deltaSent += 1;
          } else {
            deltaDropped += 1;
          }
        } else {
          fullFrame ??= this.getCanonicalFrame();
          if (this.trySendStream(ws, state, fullFrame, true)) {
            fullRecoverySent += 1;
          } else {
            fullRecoveryDropped += 1;
          }
        }
      }
    }

    return {
      streamId: this.streamId,
      seq: nextSeq,
      baseSeq: hadSnapshot ? prevSeq : null,
      legacySent,
      legacyDropped,
      deltaSent,
      deltaDropped,
      fullRecoverySent,
      fullRecoveryDropped,
      legacyBytes: legacyFrame?.length ?? 0,
      deltaBytes: deltaFrame?.length ?? 0,
      fullBytes: fullFrame?.length ?? 0,
    };
  }

  /**
   * Broadcasts an incremental activity event to all authorized clients (same frame for every protocol).
   * Dropping an activity frame under backpressure does not invalidate snapshot history baselines.
   */
  broadcastActivity(event: ActivityEvent): { sent: number; dropped: number } {
    if (this.clients.size === 0) return { sent: 0, dropped: 0 };
    const frame = encodeFrame({ type: "activity", data: event });
    let sent = 0;
    let dropped = 0;
    for (const ws of this.clients.keys()) {
      if (!this.isAuthorized(ws)) continue;
      if (this.trySendRaw(ws, frame)) {
        sent += 1;
      } else {
        dropped += 1;
      }
    }
    return { sent, dropped };
  }

  sendPong(ws: TSocket, ts?: number): boolean {
    if (!this.isAuthorized(ws)) return false;
    return this.trySendRaw(
      ws,
      encodeFrame({ type: "pong", ts: ts ?? this.nowFn() }),
    );
  }
}
