import type { PromptInput } from "./shared-types.js";
import type { SystemMessageKind } from "./system-message.js";
import type {
  ThreadTurnInitiator,
  TurnRequestEventData,
} from "./thread-events.js";

export interface BackgroundMessageCandidate {
  initiator: ThreadTurnInitiator;
  systemMessageKind: SystemMessageKind | null;
  text: string;
}

// Scripts and plugins that send through `bb thread tell` arrive with
// initiator "user". They mark themselves with a leading `[tag]` on the first
// line (`[pr-watch]`, `[board]`, `[bb automation due:…]`).
const MACHINE_NOTICE_TAG_PATTERN = /^\[[^\]\n]{1,120}\]/u;

/**
 * A message the person did not write and does not need to see as it
 * arrives: messages from other agents, bb system notices (except a child
 * that needs attention), and machine notices sent on the person's behalf.
 * A thread's first message is its task; callers keep it out of this rule.
 */
export function isBackgroundMessage(
  message: BackgroundMessageCandidate,
): boolean {
  if (message.initiator === "agent" || message.initiator === "system") {
    return message.systemMessageKind !== "child-needs-attention";
  }
  return MACHINE_NOTICE_TAG_PATTERN.test(message.text);
}

function leadingText(input: readonly PromptInput[]): string {
  for (const block of input) {
    if (block.type === "text") return block.text;
  }
  return "";
}

/**
 * The same rule for a stored turn request. A request that groups several
 * queued messages is background only when every message in it is.
 */
export function isBackgroundTurnRequest(
  data: Pick<
    TurnRequestEventData,
    "initiator" | "input" | "inputGroups" | "systemMessageKind"
  >,
): boolean {
  return (data.inputGroups ?? [data.input]).every((group) =>
    isBackgroundMessage({
      initiator: data.initiator,
      systemMessageKind: data.systemMessageKind ?? null,
      text: leadingText(group),
    }),
  );
}
