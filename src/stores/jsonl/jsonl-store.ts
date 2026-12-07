// Standard store (spec section 1): append-only JSONL journal. commitBatch = "upsert rows ->
// checkpoint row -> fsync; checkpoint より前の完全 batch のみ有効" (spec section 2) --
// concretely: every commitBatch call appends this batch's snapshot/seen/rejection lines
// followed by exactly one checkpoint line, and on (re)load, any lines appended *after* the
// last checkpoint line for their source are treated as belonging to an incomplete, crashed
// batch and are never applied to in-memory/queryable state. That is the entire mechanism
// behind "store 成功前に cursor が進まない" for this backend -- see test/unit/crash-injection.

import { existsSync } from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import type {
  Checkpoint,
  CommitBatchInput,
  RejectionRecord,
  Store,
  StoredSnapshot,
} from "../../application/types.js";
import { CheckpointConflictError } from "../../application/types.js";
import {
  type CheckpointLine,
  type RejectionLine,
  replayJsonlJournal,
  type SeenLine,
  type SnapshotLine,
  seenKey,
} from "./journal.js";

function checkpointsEqual(a: Checkpoint | null, b: Checkpoint | null): boolean {
  if (a === null || b === null) return a === b;
  return a.updatedAt === b.updatedAt && a.commentId === b.commentId && a.etag === b.etag;
}

async function appendLinesAndFsync(filePath: string, lines: readonly string[]): Promise<void> {
  const fh = await open(filePath, "a");
  try {
    for (const line of lines) {
      await fh.write(Buffer.from(`${line}\n`, "utf-8"));
    }
    await fh.sync();
  } finally {
    await fh.close();
  }
}

export class JsonlStore implements Store {
  readonly kind = "jsonl";

  private readonly checkpoints = new Map<string, Checkpoint>();
  private readonly seen = new Set<string>();
  private readonly snapshots = new Map<string, StoredSnapshot>();

  private constructor(private readonly filePath: string) {}

  static async open(filePath: string): Promise<JsonlStore> {
    await mkdir(path.dirname(filePath), { recursive: true });
    const store = new JsonlStore(filePath);
    await store.load();
    return store;
  }

  private async load(): Promise<void> {
    if (!existsSync(this.filePath)) return;
    const raw = await readFile(this.filePath, "utf-8");
    // replayJsonlJournal (journal.ts) is the single, shared implementation of "which lines
    // count as committed" -- the report layer's JsonlSnapshotReader calls the exact same
    // function, so the two can never silently diverge on what counts as an incomplete tail.
    const { checkpoints, snapshots, seen } = replayJsonlJournal(raw);
    for (const [source, checkpoint] of checkpoints) this.checkpoints.set(source, checkpoint);
    for (const [upsertKey, snapshot] of snapshots) this.snapshots.set(upsertKey, snapshot);
    for (const key of seen) this.seen.add(key);
  }

  async readCheckpoint(source: string): Promise<Checkpoint | null> {
    return this.checkpoints.get(source) ?? null;
  }

  async hasSeenMarker(repository: string, commentId: number, markerSha: string): Promise<boolean> {
    return this.seen.has(seenKey(repository, commentId, markerSha));
  }

  async readSnapshot(upsertKey: string): Promise<StoredSnapshot | null> {
    return this.snapshots.get(upsertKey) ?? null;
  }

  async commitBatch(input: CommitBatchInput): Promise<void> {
    const current = this.checkpoints.get(input.source) ?? null;
    if (!checkpointsEqual(current, input.expectedCheckpoint)) {
      throw new CheckpointConflictError(input.source, input.expectedCheckpoint, current);
    }

    const lines: string[] = [];
    for (const s of input.snapshots) {
      lines.push(
        JSON.stringify({
          t: "snapshot",
          upsertKey: s.upsertKey,
          repository: s.repository,
          payload: s.payload,
          sourceCommentId: s.sourceCommentId,
          sourceUpdatedAt: s.sourceUpdatedAt,
          markerSha: s.markerSha,
        } satisfies SnapshotLine),
      );
      if (s.markerSha) {
        lines.push(
          JSON.stringify({
            t: "seen",
            repository: s.repository,
            commentId: s.sourceCommentId,
            markerSha: s.markerSha,
          } satisfies SeenLine),
        );
      }
    }
    for (const r of input.rejections as readonly RejectionRecord[]) {
      lines.push(
        JSON.stringify({
          t: "rejection",
          repository: r.repository,
          commentId: r.commentId,
          commentUrl: r.commentUrl,
          markerSha: r.markerSha,
          reasons: r.reasons,
          detectedAt: r.detectedAt,
        } satisfies RejectionLine),
      );
      if (r.markerSha) {
        lines.push(
          JSON.stringify({
            t: "seen",
            repository: r.repository,
            commentId: r.commentId,
            markerSha: r.markerSha,
          } satisfies SeenLine),
        );
      }
    }
    lines.push(
      JSON.stringify({
        t: "checkpoint",
        source: input.source,
        checkpoint: input.nextCheckpoint,
      } satisfies CheckpointLine),
    );

    await appendLinesAndFsync(this.filePath, lines);

    for (const s of input.snapshots) {
      this.snapshots.set(s.upsertKey, s);
      if (s.markerSha) this.seen.add(seenKey(s.repository, s.sourceCommentId, s.markerSha));
    }
    for (const r of input.rejections) {
      if (r.markerSha) this.seen.add(seenKey(r.repository, r.commentId, r.markerSha));
    }
    this.checkpoints.set(input.source, input.nextCheckpoint);
  }

  async close(): Promise<void> {
    // No persistent file handle is kept open between commitBatch calls; nothing to release.
  }
}
