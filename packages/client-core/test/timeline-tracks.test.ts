import { describe, expect, it } from "vitest";
import type {
  TimelineRow,
  TimelineUserConversationRow,
} from "@bb/server-contract";
import { splitTimelineTracks } from "../src/timeline/timeline-tracks.js";

let seq = 0;

function userRow(
  turnId: string | null,
  text: string,
  overrides: Partial<TimelineUserConversationRow> = {},
): TimelineUserConversationRow {
  seq += 1;
  return {
    id: `user-${seq}`,
    threadId: "thread-1",
    turnId,
    sourceSeqStart: seq,
    sourceSeqEnd: seq,
    messageSeq: seq,
    startedAt: seq,
    createdAt: seq,
    kind: "conversation",
    role: "user",
    text,
    attachments: null,
    initiator: "user",
    senderThreadId: null,
    systemMessageKind: "unlabeled",
    systemMessageSubject: null,
    turnRequest: { isGrouped: false, kind: "message", status: "accepted" },
    mentions: [],
    ...overrides,
  };
}

function assistantRow(turnId: string, text = "reply"): TimelineRow {
  seq += 1;
  return {
    id: `assistant-${seq}`,
    threadId: "thread-1",
    turnId,
    sourceSeqStart: seq,
    sourceSeqEnd: seq,
    messageSeq: seq,
    startedAt: seq,
    createdAt: seq,
    kind: "conversation",
    role: "assistant",
    text,
    attachments: null,
    turnRequest: null,
  };
}

function ids(rows: readonly TimelineRow[]): string[] {
  return rows.map((row) => row.id);
}

describe("splitTimelineTracks", () => {
  it("moves a PR-watch notice and the turn it started to background", () => {
    const task = userRow("t1", "Fix the login bug");
    const taskReply = assistantRow("t1");
    const notice = userRow("t2", "[pr-watch] Events on pull requests:\n- #12");
    const noticeReply = assistantRow("t2");

    const split = splitTimelineTracks(
      [task, taskReply, notice, noticeReply],
      { includesThreadStart: true },
    );

    expect(ids(split.chat)).toEqual([task.id, taskReply.id]);
    expect(ids(split.background)).toEqual([notice.id, noticeReply.id]);
    expect(split.backgroundMessageCount).toBe(1);
  });

  it("moves agent messages and child outcomes, keeps needs-attention in chat", () => {
    const fromAgent = userRow("t1", "[bb message from thread:thr_a] done", {
      initiator: "agent",
      senderThreadId: "thr_a",
    });
    const childDone = userRow("t2", "[bb system]\n\n@thread:thr_b completed", {
      initiator: "system",
      systemMessageKind: "child-completed",
    });
    const childBlocked = userRow("t3", "[bb system]\n\n@thread:thr_c needs you", {
      initiator: "system",
      systemMessageKind: "child-needs-attention",
    });

    const split = splitTimelineTracks(
      [fromAgent, assistantRow("t1"), childDone, childBlocked],
      { includesThreadStart: false },
    );

    expect(ids(split.chat)).toEqual([childBlocked.id]);
    expect(split.backgroundMessageCount).toBe(2);
  });

  it("keeps the thread's first message in chat even when an agent sent it", () => {
    const spawnPrompt = userRow("t1", "[from parent] You are a child thread", {
      initiator: "agent",
      senderThreadId: "thr_parent",
    });
    const reply = assistantRow("t1");

    const fromStart = splitTimelineTracks([spawnPrompt, reply], {
      includesThreadStart: true,
    });
    expect(ids(fromStart.chat)).toEqual([spawnPrompt.id, reply.id]);

    const laterPage = splitTimelineTracks([spawnPrompt, reply], {
      includesThreadStart: false,
    });
    expect(ids(laterPage.background)).toEqual([spawnPrompt.id, reply.id]);
  });

  it("pulls a background turn into chat when the person steers into it", () => {
    const notice = userRow("t1", "[board] TRA-1 moved to Review");
    const steer = userRow("t1", "also rebase it", {
      turnRequest: { isGrouped: false, kind: "steer", status: "accepted" },
    });
    const reply = assistantRow("t1");

    const split = splitTimelineTracks([notice, steer, reply], {
      includesThreadStart: false,
    });

    expect(ids(split.chat)).toEqual([steer.id, reply.id]);
    expect(ids(split.background)).toEqual([notice.id]);
  });

  it("keeps a person's message that only mentions brackets later in the text", () => {
    const typed = userRow("t1", "rename it to [draft] please");
    const split = splitTimelineTracks([typed], { includesThreadStart: false });
    expect(ids(split.chat)).toEqual([typed.id]);
  });
});
