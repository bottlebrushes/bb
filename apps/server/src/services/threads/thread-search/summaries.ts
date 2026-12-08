import {
  getThreadSearchSummarySource,
  listThreadsNeedingSearchSummary,
  upsertThreadSearchSummary,
  type DbConnection,
  type ThreadSearchSummarySource,
} from "@bb/db";
import type { ServerLogger } from "../../../types.js";
import {
  aiServiceKey,
  type AiServiceRegistration,
  type AiServiceRegistry,
} from "../../ai/ai-service-registry.js";
import { orderedAiServices } from "../../ai/ai-tasks.js";
import type { ThreadSearchSemanticIndex } from "./semantic-index.js";

/** How often the service looks for threads whose summary is out of date. */
const TICK_INTERVAL_MS = 60_000;
/** Threads summarized per tick; a backlog drains over several ticks. */
const THREADS_PER_TICK = 15;
/** Wait this long after a thread's last update, so a summary sees a finished turn. */
const IDLE_BEFORE_SUMMARY_MS = 2 * 60_000;
const SUMMARY_TIMEOUT_MS = 30_000;
const SOURCE_MESSAGE_MAX_CHARS = 1_200;
const RECENT_MESSAGE_LIMIT = 4;
const SUMMARY_MAX_CHARS = 1_000;
/**
 * bb cloud answers titles under a small daily budget; summarizing every thread
 * would spend it. Summaries use any other text service (Codex, a Claude pool).
 */
const BB_CLOUD_PLUGIN_ID = "bb-ai";
/** A thread whose summary failed waits this long before it is tried again. */
const FAILURE_RETRY_MS = 60 * 60_000;

interface TextCompletion {
  serviceId: string;
  complete: NonNullable<AiServiceRegistration["complete"]>;
}

export function buildThreadSearchSummaryPrompt(
  source: ThreadSearchSummarySource,
): string {
  const parts = [
    "You write the search-index entry for a conversation between a person and a coding/ops agent. Someone will later look for this conversation with a vague request like \"the thread where we fixed the lead pacing\".",
    "Reply with exactly two lines and nothing else:",
    "Summary: one or two plain sentences naming what was worked on: the product, feature, bug, system, vendor, people and outcome.",
    "Keywords: 8 to 15 comma-separated search terms, including synonyms and the words a person would use to describe this work.",
    "",
    `Title: ${source.title ?? "(none)"}`,
    `First request: ${source.firstMessage ?? "(none)"}`,
  ];
  for (const message of source.recentMessages) {
    parts.push(`Later request: ${message}`);
  }
  if (source.lastReply !== null) {
    parts.push(`Agent's latest reply: ${source.lastReply}`);
  }
  return parts.join("\n");
}

interface ThreadSearchSummaryServiceOptions {
  db: DbConnection;
  logger: ServerLogger;
  aiServices: AiServiceRegistry;
  index: ThreadSearchSemanticIndex;
}

/**
 * Writes a short summary and keywords for each thread a person has talked in,
 * once the thread goes quiet, and again after each new message. Thread search
 * matches the summary by keyword and by meaning, so a thread is found by what
 * it was about even when the query shares no words with its messages.
 */
export class ThreadSearchSummaryService {
  private readonly options: ThreadSearchSummaryServiceOptions;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  /** Threads whose summary failed, skipped until the time stored for them. */
  private readonly retryAtByThreadId = new Map<string, number>();
  private readonly abort = new AbortController();

  constructor(options: ThreadSearchSummaryServiceOptions) {
    this.options = options;
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), TICK_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.abort.abort();
  }

  /** Summarizes up to one batch of out-of-date threads; returns how many it wrote. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const complete = await this.pickCompletion();
      if (complete === null) return 0;
      const now = Date.now();
      for (const [threadId, retryAt] of this.retryAtByThreadId) {
        if (retryAt <= now) this.retryAtByThreadId.delete(threadId);
      }
      const candidates = listThreadsNeedingSearchSummary(this.options.db, {
        idleBefore: now - IDLE_BEFORE_SUMMARY_MS,
        limit: THREADS_PER_TICK + this.retryAtByThreadId.size,
      }).filter(({ threadId }) => !this.retryAtByThreadId.has(threadId));
      let written = 0;
      for (const { threadId } of candidates.slice(0, THREADS_PER_TICK)) {
        if (this.abort.signal.aborted) break;
        if (await this.summarize(complete, threadId)) written += 1;
        else this.retryAtByThreadId.set(threadId, Date.now() + FAILURE_RETRY_MS);
      }
      return written;
    } finally {
      this.running = false;
    }
  }

  /** The first ready text service other than bb cloud. */
  private async pickCompletion(): Promise<TextCompletion | null> {
    for (const service of orderedAiServices(this.options)) {
      const complete = service.complete;
      if (complete === null || service.pluginId === BB_CLOUD_PLUGIN_ID) {
        continue;
      }
      const status = await this.options.aiServices.status(aiServiceKey(service));
      if (status.ready) {
        return { serviceId: service.id, complete };
      }
    }
    return null;
  }

  private async summarize(
    completion: TextCompletion,
    threadId: string,
  ): Promise<boolean> {
    const { db, logger, index } = this.options;
    const prompt = buildThreadSearchSummaryPrompt(
      getThreadSearchSummarySource(db, {
        threadId,
        recentMessageLimit: RECENT_MESSAGE_LIMIT,
        maxChars: SOURCE_MESSAGE_MAX_CHARS,
      }),
    );
    const signal = AbortSignal.any([
      this.abort.signal,
      AbortSignal.timeout(SUMMARY_TIMEOUT_MS),
    ]);
    try {
      const reply = await completion.complete(prompt, { signal });
      const text = reply.trim().slice(0, SUMMARY_MAX_CHARS);
      if (text.length === 0) return false;
      const segment = upsertThreadSearchSummary(db, { threadId, text });
      if (segment !== null) index.upsert(segment);
      return true;
    } catch (error) {
      logger.warn(
        { threadId, serviceId: completion.serviceId, err: error },
        "Thread search summary failed",
      );
      return false;
    }
  }
}
