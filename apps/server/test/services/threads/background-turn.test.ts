import { turnScope, type ThreadTurnInitiator } from "@bb/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isStoredBackgroundTurn } from "../../../src/services/threads/background-turn.js";
import {
  appendClientTurnEvent,
  appendThreadEvent,
} from "../../../src/services/threads/thread-events.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../../helpers/seed.js";
import { textInput } from "../../helpers/prompt-input.js";
import { createTestAppHarness } from "../../helpers/test-app.js";

afterEach(() => {
  vi.restoreAllMocks();
});

async function createContext() {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
  });
  const thread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
  });

  const request = (
    text: string,
    initiator: ThreadTurnInitiator,
    target: { kind: "new-turn" } | { kind: "steer"; expectedTurnId: string },
  ) =>
    appendClientTurnEvent(harness.deps, {
      threadId: thread.id,
      environmentId: environment.id,
      type: "client/turn/requested",
      originPluginId: null,
      input: textInput(text),
      target,
      execution: {
        model: "gpt-5",
        reasoningLevel: "medium",
        permissionMode: "full",
        serviceTier: "default",
        source: "client/turn/requested",
      },
      initiator,
      senderThreadId: initiator === "agent" ? "thr_sender" : null,
      requestMethod: "turn/start",
      source: "tell",
    }).requestId;

  const runTurn = (turnId: string, requestIds: readonly string[]) => {
    appendThreadEvent(harness.deps, {
      threadId: thread.id,
      environmentId: environment.id,
      type: "turn/started",
      scope: turnScope(turnId),
      data: { providerThreadId: "provider-thread" },
    });
    for (const clientRequestId of requestIds) {
      appendThreadEvent(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        type: "turn/input/accepted",
        scope: turnScope(turnId),
        data: { providerThreadId: "provider-thread", clientRequestId },
      });
    }
  };

  const isBackground = (turnId: string) =>
    isStoredBackgroundTurn(harness.db, { threadId: thread.id, turnId });

  return { harness, request, runTurn, isBackground };
}

describe("isStoredBackgroundTurn", () => {
  it("separates turns started by machine notices and agents from the person's turns", async () => {
    const { harness, request, runTurn, isBackground } = await createContext();
    try {
      runTurn("t1", [request("[from parent] Fix CI", "agent", { kind: "new-turn" })]);
      runTurn("t2", [request("[pr-watch] #12 approved", "user", { kind: "new-turn" })]);
      runTurn("t3", [request("done, merging", "agent", { kind: "new-turn" })]);
      runTurn("t4", [request("also update the docs", "user", { kind: "new-turn" })]);

      // The thread's task message is never background, whoever sent it.
      expect(isBackground("t1")).toBe(false);
      expect(isBackground("t2")).toBe(true);
      expect(isBackground("t3")).toBe(true);
      expect(isBackground("t4")).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it("treats a background turn the person steered into as theirs", async () => {
    const { harness, request, runTurn, isBackground } = await createContext();
    try {
      runTurn("t1", [request("Fix CI", "user", { kind: "new-turn" })]);
      runTurn("t2", [
        request("[board] TRA-1 moved to Review", "user", { kind: "new-turn" }),
        request("rebase it first", "user", { kind: "steer", expectedTurnId: "t2" }),
      ]);

      expect(isBackground("t2")).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });
});
