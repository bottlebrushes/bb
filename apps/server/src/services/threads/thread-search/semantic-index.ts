import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  getLatestThreadUpdatedAt,
  listThreadSearchEmbeddingSegmentsAfter,
  listThreadTitleEmbeddingSegmentsUpdatedSince,
  type DbConnection,
  type ThreadSearchEmbeddingSegment,
  type ThreadSearchSemanticMatch,
} from "@bb/db";
import type { ServerLogger } from "../../../types.js";
import {
  loadStaticEmbeddingModel,
  type StaticEmbeddingModel,
} from "./static-embedding-model.js";

/** model2vec static embeddings: a token-vector lookup and a mean, ~10 µs per query on CPU. */
const MODEL_REPOSITORY = "minishlab/potion-retrieval-32M";
const MODEL_REVISION = "6fc8051fab2a1e0ee76689cf08c853792ac285e7";
const MODEL_FILES = ["tokenizer.json", "model.safetensors"] as const;
/** Segments embedded per step, between event-loop yields (~50 ms of work). */
const SYNC_BATCH_SIZE = 200;
/** How often the index picks up new messages and renamed threads between searches. */
const SYNC_INTERVAL_MS = 15_000;
const SEMANTIC_MATCH_LIMIT = 200;
/**
 * Leading phrases that only say "find a thread" ("can you find me the thread
 * where we were …"); they would pull every earlier find-a-thread request to the top.
 */
const FIND_THREAD_PREAMBLE =
  /^\s*(?:(?:can|could) you |please |pls )?(?:find|locate|get|show|open|pull up|look up|search for)(?: me)?(?: the| a| that)? (?:thread|chat|convo|conversation)s?(?: (?:where|in which|that|when|about|on|for)(?: (?:we|i)(?: were| was| did| had)?)?)?\s*/iu;

export function threadSearchModelDir(dataDir: string): string {
  return join(dataDir, "models", "potion-retrieval-32M");
}

export function stripFindThreadPreamble(query: string): string {
  const stripped = query.replace(FIND_THREAD_PREAMBLE, "").trim();
  return stripped.length > 0 ? stripped : query.trim();
}

interface ThreadSearchSemanticIndexOptions {
  db: DbConnection;
  logger: ServerLogger;
  modelDir: string;
  /** Fetch the model from Hugging Face when `modelDir` lacks it. */
  downloadModel: boolean;
}

/**
 * In-memory embedding index over thread titles and the messages people typed.
 * It builds in the background after start; until then (or without a model)
 * `search` returns no matches and thread search runs on keywords alone.
 */
export class ThreadSearchSemanticIndex {
  private readonly options: ThreadSearchSemanticIndexOptions;
  private model: StaticEmbeddingModel | null = null;
  private vectors = new Float32Array(0);
  private rowids: number[] = [];
  private threadIds: string[] = [];
  private readonly slotByRowid = new Map<number, number>();
  private maxRowid = 0;
  private threadsUpdatedSince = 0;
  private stopped = false;
  private syncTimer: NodeJS.Timeout | undefined;

  constructor(options: ThreadSearchSemanticIndexOptions) {
    this.options = options;
  }

  start(): void {
    void this.build().catch((error: unknown) => {
      this.model = null;
      this.options.logger.warn(
        { err: error },
        "Thread search runs on keywords only: the semantic index failed to build",
      );
    });
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.syncTimer);
  }

  get size(): number {
    return this.rowids.length;
  }

  /** Re-embeds a segment rewritten in place, such as a regenerated summary. */
  upsert(segment: ThreadSearchEmbeddingSegment): void {
    if (this.model === null || segment.rowid > this.maxRowid) return;
    this.put(this.model, segment);
  }

  /** Threads closest in meaning to the query, best first, with their closest segment. */
  search(query: string): ThreadSearchSemanticMatch[] {
    const model = this.model;
    if (model === null) return [];
    this.sync(model);
    const queryVector = model.encode(stripFindThreadPreamble(query));
    if (queryVector === null) return [];

    const dimensions = model.dimensions;
    const best = new Map<string, { score: number; segmentRowid: number }>();
    for (let slot = 0; slot < this.rowids.length; slot += 1) {
      let score = 0;
      const offset = slot * dimensions;
      for (let index = 0; index < dimensions; index += 1) {
        score += this.vectors[offset + index]! * queryVector[index]!;
      }
      const threadId = this.threadIds[slot]!;
      const current = best.get(threadId);
      if (current === undefined || score > current.score) {
        best.set(threadId, { score, segmentRowid: this.rowids[slot]! });
      }
    }
    return [...best]
      .sort((left, right) => right[1].score - left[1].score)
      .slice(0, SEMANTIC_MATCH_LIMIT)
      .map(([threadId, match]) => ({
        threadId,
        segmentRowid: match.segmentRowid,
      }));
  }

  private async build(): Promise<void> {
    const { logger, modelDir } = this.options;
    if (!(await this.ensureModelFiles())) return;
    const startedAt = Date.now();
    const model = await loadStaticEmbeddingModel(modelDir);
    this.threadsUpdatedSince = getLatestThreadUpdatedAt(this.options.db);
    while (!this.stopped) {
      if (this.syncNewSegments(model, SYNC_BATCH_SIZE) < SYNC_BATCH_SIZE) {
        break;
      }
      await yieldToEventLoop();
    }
    if (this.stopped) return;
    this.model = model;
    this.syncTimer = setInterval(() => this.sync(model), SYNC_INTERVAL_MS);
    this.syncTimer.unref();
    logger.info(
      { segments: this.size, durationMs: Date.now() - startedAt },
      "Thread search semantic index ready",
    );
  }

  /**
   * Re-embeds renamed titles and one batch of new segments. The timer keeps
   * the index current; a search syncs too so a message sent seconds ago is found.
   */
  private sync(model: StaticEmbeddingModel): void {
    this.syncTitles(model);
    this.syncNewSegments(model, SYNC_BATCH_SIZE);
  }

  private async ensureModelFiles(): Promise<boolean> {
    const { logger, modelDir, downloadModel } = this.options;
    const missing: string[] = [];
    for (const file of MODEL_FILES) {
      try {
        await access(join(modelDir, file));
      } catch {
        missing.push(file);
      }
    }
    if (missing.length === 0) return true;
    if (!downloadModel) {
      logger.info(
        { modelDir },
        "Thread search runs on keywords only: no embedding model",
      );
      return false;
    }
    await mkdir(modelDir, { recursive: true });
    for (const file of missing) {
      const url = `https://huggingface.co/${MODEL_REPOSITORY}/resolve/${MODEL_REVISION}/${file}`;
      logger.info({ url }, "Downloading the thread search embedding model");
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Downloading ${url} failed: HTTP ${response.status}`);
      }
      const target = join(modelDir, file);
      const partial = `${target}.partial`;
      try {
        await writeFile(partial, new Uint8Array(await response.arrayBuffer()));
        await rename(partial, target);
      } finally {
        await rm(partial, { force: true });
      }
    }
    return true;
  }

  /** Embeds up to `limit` segments added since the last sync; returns how many it read. */
  private syncNewSegments(model: StaticEmbeddingModel, limit: number): number {
    const segments = listThreadSearchEmbeddingSegmentsAfter(this.options.db, {
      afterRowid: this.maxRowid,
      limit,
    });
    for (const segment of segments) {
      this.put(model, segment);
      this.maxRowid = Math.max(this.maxRowid, segment.rowid);
    }
    return segments.length;
  }

  /** Titles are rewritten in place, so re-embed those of threads that changed. */
  private syncTitles(model: StaticEmbeddingModel): void {
    const latest = getLatestThreadUpdatedAt(this.options.db);
    const segments = listThreadTitleEmbeddingSegmentsUpdatedSince(
      this.options.db,
      this.threadsUpdatedSince,
    );
    this.threadsUpdatedSince = latest;
    for (const segment of segments) {
      if (segment.rowid <= this.maxRowid) this.put(model, segment);
    }
  }

  private put(
    model: StaticEmbeddingModel,
    segment: ThreadSearchEmbeddingSegment,
  ): void {
    const vector = model.encode(segment.text);
    if (vector === null) return;
    const dimensions = model.dimensions;
    let slot = this.slotByRowid.get(segment.rowid);
    if (slot === undefined) {
      slot = this.rowids.length;
      if ((slot + 1) * dimensions > this.vectors.length) {
        const grown = new Float32Array(
          Math.max(1_024, (slot + 1) * 2) * dimensions,
        );
        grown.set(this.vectors);
        this.vectors = grown;
      }
      this.rowids.push(segment.rowid);
      this.threadIds.push(segment.threadId);
      this.slotByRowid.set(segment.rowid, slot);
    }
    this.vectors.set(vector, slot * dimensions);
  }
}
