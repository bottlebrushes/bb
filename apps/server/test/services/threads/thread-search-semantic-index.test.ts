import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createProject,
  createThread,
  noopNotifier,
  updateThread,
  upsertHost,
  type DbConnection,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import { testLogger } from "../../helpers/test-app.js";
import { ThreadSearchSemanticIndex } from "../../../src/services/threads/thread-search/semantic-index.js";

const modelDir =
  "/home/daniel/.cache/huggingface/hub/models--minishlab--potion-retrieval-32M/snapshots/6fc8051fab2a1e0ee76689cf08c853792ac285e7";

function setup() {
  const db = createMigratedConnection();
  const host = upsertHost(db, noopNotifier, { name: "test-host" });
  const { project } = createProject(db, noopNotifier, {
    name: "test-project",
    source: { type: "local_path", hostId: host.id, path: "/tmp/test" },
  });
  let sequence = 0;
  const addUserMessage = (threadId: string, text: string): void => {
    sequence += 1;
    db.$client
      .prepare(
        `INSERT INTO thread_search_segments
          (id, thread_id, source_kind, source_key, source_seq, text, created_at, updated_at)
          VALUES (?, ?, 'user_message', ?, ?, ?, 0, 0)`,
      )
      .run(`${threadId}:user_message:${sequence}`, threadId, `event:${sequence}`, sequence, text);
  };
  const addThread = (title: string, message: string): string => {
    const thread = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "codex",
      title,
    });
    addUserMessage(thread.id, message);
    return thread.id;
  };
  return { db, addThread, addUserMessage };
}

async function startedIndex(db: DbConnection) {
  const index = new ThreadSearchSemanticIndex({
    db,
    logger: testLogger,
    modelDir,
    downloadModel: false,
  });
  index.start();
  await expect.poll(() => index.search("anything").length, { timeout: 30_000 }).toBeGreaterThan(0);
  return index;
}

describe.skipIf(!existsSync(modelDir))("thread search semantic index", () => {
  it("finds a thread by meaning when it shares no keyword with the query", async () => {
    const { db, addThread } = setup();
    const cooking = addThread("Weeknight dinners", "plan easy pasta recipes for the week");
    addThread("Deploy pipeline", "set up the merge queue and production deploys");
    const index = await startedIndex(db);

    expect(index.search("find the thread about cooking food")[0]?.threadId).toBe(cooking);
  });

  it("indexes messages and title changes that arrive after it is built", async () => {
    const { db, addThread, addUserMessage } = setup();
    addThread("Deploy pipeline", "set up the merge queue and production deploys");
    const later = addThread("Untitled", "hello");
    const index = await startedIndex(db);

    addUserMessage(later, "the kitchen sink is leaking water under the cabinet");
    expect(index.search("plumbing repair")[0]?.threadId).toBe(later);

    const renamed = addThread("Notes", "misc");
    updateThread(db, noopNotifier, renamed, { title: "Guitar lessons and chord practice" });
    expect(index.search("learning to play music")[0]?.threadId).toBe(renamed);
  });
});
