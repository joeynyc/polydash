import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const MIN_JOURNAL_LIMIT_BYTES = 64 * 1024;
const MAX_JOURNAL_AGE_MS = 30 * 60 * 1000;
const SNAPSHOT_CHUNK_CHARS = 256 * 1024;
const JOURNAL_ID = /^[0-9a-f]{16}$/;
const STALE_SUFFIX = /^(?:journal\.[0-9a-f]{16}|tmp\.\d+\.[0-9a-f]+)$/;

/** What a store provides so its state can be saved incrementally. All methods are synchronous. */
export interface JournalSource<Changes, Delta> {
  /** Hands over the record of what changed since the last call and starts a new one. */
  takeChanges(): Changes;
  /** Merges an unsaved record back underneath whatever changed since it was taken. */
  restoreChanges(changes: Changes): void;
  /** The journal entry for `changes` read from current state, or null when there are none. */
  encodeChanges(changes: Changes): Delta | null;
  /**
   * Members of the full JSON object (without the outer braces), in pieces. Consumed across
   * awaits: anything that changes meanwhile must show up in the next `takeChanges()`.
   */
  snapshotChunks(): Iterable<string>;
}

async function ensurePrivateDir(dir: string): Promise<void> {
  const created = await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  if (created) {
    let cur = dir;
    while (cur && cur.length >= created.length) {
      await fsp.chmod(cur, 0o700).catch(() => undefined);
      if (cur === created) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
}

/**
 * Persists one JSON state file as a full snapshot plus an append-only journal.
 *
 * - A save appends one line with everything that changed to `<file>.journal.<id>`. Once the
 *   journal outgrows the snapshot, or the snapshot is 30 minutes old, both are replaced. The
 *   age limit bounds what a reader that ignores the journal (an older release after a crash)
 *   misses, and how long a change that a store forgot to record stays unsaved.
 * - The snapshot names its journal (`journalId`), so renaming a new snapshot into place is the
 *   single commit point and a journal can never be applied to another snapshot.
 * - A process only appends to a snapshot it wrote itself. After a start, or when another
 *   process or a manual restore replaced the file, the next save writes a full snapshot.
 * - A clean `close()` leaves one plain JSON file and no journal.
 */
export class JournaledFile<Changes, Delta> {
  private readonly filePath: string;
  private readonly label: string;
  private readonly source: JournalSource<Changes, Delta>;

  private version = 0;
  private savedVersion = 0;
  private journalId: string | null = null;
  private journalBytes = 0;
  private ownSnapshot: { size: number; mtimeMs: number; writtenAt: number } | null = null;

  private active: Promise<void> = Promise.resolve();
  private queued: Promise<void> | null = null;
  private foldRequested = false;

  constructor(filePath: string, label: string, source: JournalSource<Changes, Delta>) {
    this.filePath = filePath;
    this.label = label;
    this.source = source;
  }

  markDirty(): void {
    this.version += 1;
  }

  isDirty(): boolean {
    return this.savedVersion < this.version;
  }

  /** Whether a periodic save has work: unsaved changes, or a journal that should be folded by now. */
  needsSave(): boolean {
    return this.isDirty() || (this.journalId !== null && this.snapshotExpired());
  }

  /** True for a journal left by a crash, too: its snapshot is not ours. Uses a clock that cannot jump back. */
  private snapshotExpired(): boolean {
    return !this.ownSnapshot || performance.now() - this.ownSnapshot.writtenAt >= MAX_JOURNAL_AGE_MS;
  }

  private journalPath(id: string): string {
    return `${this.filePath}.journal.${id}`;
  }

  /** Feeds every intact journal line belonging to a just-parsed snapshot to `apply`, oldest first. */
  replay(snapshot: object, apply: (delta: Delta) => void): void {
    const id = "journalId" in snapshot ? snapshot.journalId : null;
    if (typeof id !== "string" || !JOURNAL_ID.test(id)) return;
    this.journalId = id;
    try {
      const text = fs.readFileSync(this.journalPath(id), "utf8");
      let pos = 0;
      // A last line without its newline is an append cut short by a crash: never acknowledged.
      for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", pos)) {
        apply(JSON.parse(text.slice(pos, nl)));
        pos = nl + 1;
      }
    } catch {
      console.error(
        `[${this.label}] Unreadable journal for ${path.basename(this.filePath)}; kept everything before the damage`,
      );
      this.backupJournals();
    }
  }

  /** Copies journals aside as `.corrupt.*` before the next full save removes them. */
  backupJournals(): void {
    try {
      const dir = path.dirname(this.filePath);
      const prefix = `${path.basename(this.filePath)}.journal.`;
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith(prefix) || !JOURNAL_ID.test(name.slice(prefix.length))) continue;
        const backup = path.join(dir, `${name}.corrupt.${Date.now()}`);
        fs.copyFileSync(path.join(dir, name), backup);
        fs.chmodSync(backup, 0o600);
      }
    } catch {
      console.error(`[${this.label}] Failed to back up journal`);
    }
  }

  /**
   * Resolves once everything changed before the call is on disk, or the write failed (then
   * `isDirty()` stays true and the next save retries). Never rejects. At most one save waits
   * behind the running one, so a hung disk queues nothing.
   */
  save(): Promise<void> {
    this.queued ??= this.active.then(() => {
      this.queued = null;
      this.active = this.write();
      return this.active;
    });
    return this.queued;
  }

  /** Final save: folds the journal into one plain file. False if changes are still unsaved after `timeoutMs`. */
  async close(timeoutMs: number): Promise<boolean> {
    if (this.isDirty() || this.journalId !== null) {
      this.foldRequested = true;
      void this.save();
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.queued ?? this.active,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
    if (this.journalId !== null && !this.isDirty()) {
      console.warn(
        `[${this.label}] Stopped before merging the journal into ${path.basename(this.filePath)}. Nothing is lost, but start and stop once more before switching to an older release.`,
      );
    }
    return !this.isDirty();
  }

  private async write(): Promise<void> {
    const fold = this.foldRequested;
    this.foldRequested = false;
    if (fold && !this.isDirty() && this.journalId === null) return;
    let appended = false;
    try {
      // Append even when a full write follows: a failed or interrupted one then loses nothing.
      if (await this.canAppend()) {
        await this.append();
        appended = true;
      }
      if (!appended || fold || this.journalBytes >= this.journalLimit() || this.snapshotExpired()) {
        await this.writeSnapshot(fold);
      }
    } catch (err) {
      if (!appended) this.markDirty();
      console.error(
        `[${this.label}] Failed to save ${path.basename(this.filePath)}:`,
        err instanceof Error ? err.message : "write error",
      );
    }
  }

  private journalLimit(): number {
    return Math.max(this.ownSnapshot?.size ?? 0, MIN_JOURNAL_LIMIT_BYTES);
  }

  private async canAppend(): Promise<boolean> {
    // Twice the limit is only reached when full writes keep failing; stop growing the journal then.
    if (!this.ownSnapshot || this.journalId === null || this.journalBytes >= 2 * this.journalLimit()) {
      return false;
    }
    try {
      const snapshot = await fsp.stat(this.filePath);
      const journal = await fsp.stat(this.journalPath(this.journalId));
      return (
        snapshot.size === this.ownSnapshot.size &&
        snapshot.mtimeMs === this.ownSnapshot.mtimeMs &&
        journal.size >= this.journalBytes
      );
    } catch {
      return false;
    }
  }

  private async append(): Promise<void> {
    const version = this.version;
    const changes = this.source.takeChanges();
    const delta = this.source.encodeChanges(changes);
    if (delta !== null) {
      const line = Buffer.from(`${JSON.stringify(delta)}\n`);
      try {
        const fh = await fsp.open(
          this.journalPath(this.journalId!),
          fs.constants.O_WRONLY | fs.constants.O_APPEND,
        );
        try {
          await fh.truncate(this.journalBytes); // drop what a failed append left behind
          await fh.writeFile(line);
        } finally {
          await fh.close();
        }
      } catch (err) {
        this.source.restoreChanges(changes);
        throw err;
      }
      this.journalBytes += line.length;
    }
    this.savedVersion = version;
  }

  private async writeSnapshot(fold: boolean): Promise<void> {
    await ensurePrivateDir(path.dirname(this.filePath));
    const id = crypto.randomBytes(8).toString("hex");
    const tmp = `${this.filePath}.tmp.${process.pid}.${id}`;
    const taken: Changes[] = [];
    let journalId: string | null = null;
    try {
      const fh = await fsp.open(tmp, "wx", 0o600);
      const writtenAt = performance.now();
      let version: number;
      let lateLine = "";
      let stat: fs.Stats;
      try {
        // No await between taking the changes and the first chunk, or a change could be in both.
        taken.push(this.source.takeChanges());
        let buf = "{";
        for (const chunk of this.source.snapshotChunks()) {
          buf += chunk;
          if (buf.length >= SNAPSHOT_CHUNK_CHARS) {
            await fh.writeFile(buf);
            buf = "";
          }
        }
        // Whatever changed while streaming starts the new journal, before the rename publishes it.
        version = this.version;
        const late = this.source.takeChanges();
        taken.push(late);
        const delta = this.source.encodeChanges(late);
        if (delta !== null) lateLine = `${JSON.stringify(delta)}\n`;
        if (!fold || delta !== null) journalId = id;
        await fh.writeFile(journalId === null ? `${buf}}` : `${buf},"journalId":"${id}"}`);
        stat = await fh.stat();
      } finally {
        await fh.close();
      }
      if (journalId !== null) {
        await fsp.writeFile(this.journalPath(id), lateLine, { flag: "wx", mode: 0o600 });
      }
      await fsp.rename(tmp, this.filePath);
      this.journalId = journalId;
      this.journalBytes = Buffer.byteLength(lateLine);
      this.ownSnapshot = { size: stat.size, mtimeMs: stat.mtimeMs, writtenAt };
      this.savedVersion = version;
    } catch (err) {
      for (const changes of taken.reverse()) this.source.restoreChanges(changes);
      await fsp.unlink(tmp).catch(() => undefined);
      await fsp.unlink(this.journalPath(id)).catch(() => undefined);
      throw err;
    }
    await this.removeStaleFiles();
  }

  /** The snapshot just written replaces every older journal, and temp files left by a crash. */
  private async removeStaleFiles(): Promise<void> {
    const dir = path.dirname(this.filePath);
    const prefix = `${path.basename(this.filePath)}.`;
    for (const name of await fsp.readdir(dir).catch(() => [])) {
      if (!name.startsWith(prefix)) continue;
      const suffix = name.slice(prefix.length);
      if (!STALE_SUFFIX.test(suffix) || suffix === `journal.${this.journalId}`) continue;
      await fsp.unlink(path.join(dir, name)).catch(() => undefined);
    }
  }
}
