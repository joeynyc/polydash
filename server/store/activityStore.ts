import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { ActivityEvent, AlertSeverity } from "../../shared/types.ts";
import { getConfigDir } from "../config.ts";

const MAX_EVENTS = 250;
const MAX_MESSAGE_LEN = 180;
const MAX_DETAIL_LEN = 240;
const MAX_METER_ID_LEN = 120;
const MAX_METER_NAME_LEN = 80;

const VALID_ACTIVITY_CATEGORIES = new Set<ActivityEvent["category"]>([
  "node",
  "engine",
  "thermal",
  "memory",
  "roce",
  "power",
  "system",
]);

function sanitizeIdentifier(
  raw: unknown,
  maxLen: number,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen);
}

function sanitizeNodeIdList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const id = sanitizeIdentifier(entry, MAX_METER_ID_LEN);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

const RAW_SHELL_LEAK_RE =
  /Command failed:|__POLYDASH_|__[A-Z][A-Z0-9]{2,}_[A-Z0-9][A-Z0-9_]*|\/bin\/sh|\/bin\/bash|ssh\s+-o|BatchMode=yes|ControlMaster=|nvidia-smi\s+--query|vm_stat\s|ioreg\s+-/i;

function sanitizeText(
  raw: string | undefined,
  maxLen: number,
  isDetail: boolean,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  // Strip ANSI escape codes & NUL bytes
  const stripped = raw
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\x00/g, "")
    .trim();
  if (!stripped) return undefined;

  if (RAW_SHELL_LEAK_RE.test(stripped)) {
    // Extract a clean, concise error summary instead of raw shell script text
    if (/timed?\s*out|SIGTERM|SIGKILL/i.test(stripped)) {
      return isDetail
        ? "Remote telemetry command timed out"
        : "Telemetry command timed out";
    }
    if (/Permission denied|Host key verification/i.test(stripped)) {
      return "SSH authentication failed";
    }
    if (/Connection refused|No route to host|Could not resolve/i.test(stripped)) {
      return "SSH host unreachable";
    }
    if (/exit\s+255|ControlSocket|Broken pipe/i.test(stripped)) {
      return "SSH connection closed (exit 255)";
    }
    return isDetail
      ? "Remote telemetry command failed"
      : "Telemetry command failed";
  }

  // Collapse multi-line output into a single clean line and cap length
  const singleLine = stripped.replace(/[\r\n\t]+/g, " · ").replace(/\s{2,}/g, " ");
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 3)}...`;
}

export interface ActivityStoreOptions {
  filePath?: string;
  readOnly?: boolean;
}

export class ActivityStore {
  private events: ActivityEvent[] = [];
  private filePath: string;
  private readOnly: boolean;
  private listeners = new Set<(event: ActivityEvent) => void>();
  private counter = 0;
  private persistTimer: NodeJS.Timeout | null = null;
  private dirty = false;
  private saveVersion = 0;
  private savedVersion = 0;
  private writeQueue: Promise<void> = Promise.resolve();
  private saveSeq = 0;

  constructor(opts?: ActivityStoreOptions | string) {
    if (typeof opts === "string") {
      this.filePath = opts;
      this.readOnly = false;
    } else {
      this.filePath =
        opts?.filePath ?? path.join(getConfigDir(), "activity.json");
      this.readOnly = Boolean(opts?.readOnly);
    }

    if (!this.readOnly) {
      this.load();
      this.persistTimer = setInterval(() => {
        if (this.dirty) {
          void this.save();
        }
      }, 30_000);
      this.persistTimer.unref();
    }
  }

  private markDirty(): void {
    this.saveVersion += 1;
    this.dirty = true;
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        let sanitizedAny = false;
        const cleaned: ActivityEvent[] = [];
        for (const item of parsed.slice(0, MAX_EVENTS)) {
          if (!item || typeof item !== "object") continue;
          const origMsg = typeof item.message === "string" ? item.message : "";
          const origDetail =
            typeof item.detail === "string" ? item.detail : undefined;
          const message =
            sanitizeText(origMsg, MAX_MESSAGE_LEN, false) ?? "Event";
          const detail = sanitizeText(origDetail, MAX_DETAIL_LEN, true);
          if (message !== origMsg || detail !== origDetail) {
            sanitizedAny = true;
          }
          const category: ActivityEvent["category"] =
            typeof item.category === "string" &&
            VALID_ACTIVITY_CATEGORIES.has(
              item.category as ActivityEvent["category"],
            )
              ? (item.category as ActivityEvent["category"])
              : "system";
          const meterId = sanitizeIdentifier(item.meterId, MAX_METER_ID_LEN);
          const meterName = meterId
            ? sanitizeText(
                typeof item.meterName === "string" ? item.meterName : undefined,
                MAX_METER_NAME_LEN,
                false,
              )
            : undefined;
          const meterNodeIds = meterId
            ? sanitizeNodeIdList(item.meterNodeIds)
            : undefined;
          if (
            (typeof item.meterId === "string" && meterId !== item.meterId) ||
            (typeof item.meterName === "string" && meterName !== item.meterName)
          ) {
            sanitizedAny = true;
          }
          cleaned.push({
            id:
              typeof item.id === "string" && item.id
                ? item.id
                : `evt-load-${++this.counter}`,
            ts: typeof item.ts === "number" && Number.isFinite(item.ts)
              ? item.ts
              : Date.now(),
            severity:
              item.severity === "critical" ||
              item.severity === "warning" ||
              item.severity === "info"
                ? item.severity
                : "info",
            nodeId: typeof item.nodeId === "string" ? item.nodeId : null,
            nodeName: typeof item.nodeName === "string" ? item.nodeName : null,
            ...(meterId !== undefined ? { meterId } : {}),
            ...(meterName !== undefined ? { meterName } : {}),
            ...(meterNodeIds !== undefined ? { meterNodeIds } : {}),
            category,
            message,
            detail,
          });
        }
        this.events = cleaned;
        if (sanitizedAny) {
          this.markDirty();
        }
      }
    } catch {
      // Ignore corrupt activity log
    }
  }

  /**
   * Async atomic write serialized through a promise queue (off the event loop).
   * Preserves `dirty = true` on failure so writes are retried safely.
   */
  save(): Promise<void> {
    if (this.readOnly) return Promise.resolve();
    const targetVersion = this.saveVersion;
    const serialized = JSON.stringify(this.events.slice(0, MAX_EVENTS));
    const seq = ++this.saveSeq;
    const tmp = `${this.filePath}.tmp.${process.pid}.${seq}`;

    this.writeQueue = this.writeQueue
      .catch(() => undefined)
      .then(async () => {
        try {
          await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
          await fsp.writeFile(tmp, serialized, "utf8");
          await fsp.rename(tmp, this.filePath);
          if (targetVersion > this.savedVersion) {
            this.savedVersion = targetVersion;
          }
          if (this.savedVersion >= this.saveVersion) {
            this.dirty = false;
          }
        } catch (err) {
          this.dirty = true;
          await fsp.unlink(tmp).catch(() => undefined);
          console.error("[activityStore] Failed to save activity.json:", err);
        }
      });

    return this.writeQueue;
  }

  onEvent(listener: (event: ActivityEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  push(input: {
    severity: AlertSeverity;
    nodeId: string | null;
    nodeName: string | null;
    meterId?: string | null;
    meterName?: string | null;
    meterNodeIds?: string[];
    category: ActivityEvent["category"];
    message: string;
    detail?: string;
  }): ActivityEvent {
    const meterId = sanitizeIdentifier(input.meterId, MAX_METER_ID_LEN);
    const meterName = meterId
      ? sanitizeText(input.meterName ?? undefined, MAX_METER_NAME_LEN, false)
      : undefined;
    const meterNodeIds = meterId
      ? sanitizeNodeIdList(input.meterNodeIds)
      : undefined;
    const event: ActivityEvent = {
      id: `evt-${Date.now()}-${++this.counter}`,
      ts: Date.now(),
      severity: input.severity,
      nodeId: input.nodeId,
      nodeName: input.nodeName,
      ...(meterId !== undefined ? { meterId } : {}),
      ...(meterName !== undefined ? { meterName } : {}),
      ...(meterNodeIds !== undefined ? { meterNodeIds } : {}),
      category: input.category,
      message:
        sanitizeText(input.message, MAX_MESSAGE_LEN, false) ?? input.message,
      detail: sanitizeText(input.detail, MAX_DETAIL_LEN, true),
    };
    this.events.unshift(event);
    if (this.events.length > MAX_EVENTS) {
      this.events.length = MAX_EVENTS;
    }
    this.markDirty();
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore subscriber error
      }
    }
    return event;
  }

  getEvents(limit = 100): ActivityEvent[] {
    return this.events.slice(0, limit);
  }

  isDirty(): boolean {
    return this.dirty;
  }

  async dispose(timeoutMs = 3000): Promise<boolean> {
    if (this.persistTimer) {
      clearInterval(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.readOnly) return true;
    const pending = this.dirty ? this.save() : this.writeQueue;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      pending.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    return !this.dirty;
  }
}
