import { describe, expect, it } from "vitest";
import {
  createProject,
  createThread,
  noopNotifier,
  searchThreadsWithPendingInteractionState,
  upsertHost,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import { testLogger } from "../../helpers/test-app.js";
import {
  createAiServiceRegistry,
  type AiServiceRegistration,
} from "../../../src/services/ai/ai-service-registry.js";
import { ThreadSearchSemanticIndex } from "../../../src/services/threads/thread-search/semantic-index.js";
import { ThreadSearchSummaryService } from "../../../src/services/threads/thread-search/summaries.js";

const QUIET = Date.now() - 10 * 60_000;

function setup(complete: (prompt: string) => Promise<string>) {
  const db = createMigratedConnection();
  const host = upsertHost(db, noopNotifier, { name: "test-host" });
  const { project } = createProject(db, noopNotifier, {
    name: "test-project",
    source: { type: "local_path", hostId: host.id, path: "/tmp/test" },
  });
  let sequence = 0;
  const addUserMessage = (threadId: string, text: string, at: number): void => {
    sequence += 1;
    db.$client
      .prepare(
        `INSERT INTO thread_search_segments
          (id, thread_id, source_kind, source_key, source_seq, text, created_at, updated_at)
          VALUES (?, ?, 'user_message', ?, ?, ?, ?, ?)`,
      )
      .run(`${threadId}:user_message:${sequence}`, threadId, `event:${sequence}`, sequence, text, at, at);
    db.$client.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(at, threadId);
  };
  const addThread = (title: string, message: string): string => {
    const thread = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
      title,
    });
    addUserMessage(thread.id, message, QUIET);
    return thread.id;
  };
  const prompts: string[] = [];
  const aiServices = createAiServiceRegistry();
  const service = (pluginId: string, reply: (prompt: string) => Promise<string>): AiServiceRegistration => ({
    id: pluginId,
    displayName: pluginId,
    pluginId,
    builtin: false,
    complete: reply,
    transcribe: null,
    status: null,
  });
  aiServices.register(
    service("bb-ai", async () => {
      throw new Error("bb cloud must not write summaries");
    }),
  );
  aiServices.register(
    service("provider-codex", async (prompt) => {
      prompts.push(prompt);
      return complete(prompt);
    }),
  );
  const summaries = new ThreadSearchSummaryService({
    db,
    logger: testLogger,
    aiServices,
    index: new ThreadSearchSemanticIndex({
      db,
      logger: testLogger,
      modelDir: "/nonexistent",
      downloadModel: false,
    }),
  });
  return { db, addThread, addUserMessage, prompts, summaries };
}

describe("thread search summaries", () => {
  it("makes a thread findable by words only its summary holds, without showing the summary", async () => {
    const { db, addThread, summaries } = setup(
      async () => "Summary: Rolled out white-label hosted auth.\nKeywords: nylas, mailbox connect",
    );
    const thread = addThread("Connect flow", "make the sign-in page show our domain");

    expect(await summaries.tick()).toBe(1);

    const results = searchThreadsWithPendingInteractionState(db, {
      query: "find the nylas thread",
      limitPerGroup: 20,
    });
    expect(results.active.results.map((result) => result.thread.id)).toEqual([thread]);
    expect(
      results.active.results[0]?.matches.map((match) => match.sourceKind),
    ).not.toContain("summary");
  });

  it("summarizes again only after someone writes a new message", async () => {
    const { db, addThread, addUserMessage, prompts, summaries } = setup(async () => "Summary: x");
    const thread = addThread("Pacing", "cap warm leads per day");

    await summaries.tick();
    expect(await summaries.tick()).toBe(0);

    db.$client
      .prepare("UPDATE thread_search_segments SET updated_at = ? WHERE source_kind = 'summary'")
      .run(QUIET + 1);
    addUserMessage(thread, "also cap related leads", QUIET + 60_000);
    expect(await summaries.tick()).toBe(1);
    expect(prompts.at(-1)).toContain("also cap related leads");
  });

  it("keeps summarizing other threads when one fails", async () => {
    const { addThread, summaries } = setup(async (prompt) => {
      if (prompt.includes("poison")) throw new Error("model refused");
      return "Summary: fine";
    });
    addThread("Broken", "poison pill");
    addThread("Fine", "ordinary request");

    expect(await summaries.tick()).toBe(1);
    expect(await summaries.tick()).toBe(0);
  });
});
