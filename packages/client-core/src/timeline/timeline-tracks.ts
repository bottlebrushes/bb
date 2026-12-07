import type {
  TimelineRow,
  TimelineUserConversationRow,
} from "@bb/server-contract";

/**
 * A thread's timeline splits into two tracks for display only; the provider
 * history is one conversation either way.
 *
 * - `chat`: what the person typed, and the turns that answer it.
 * - `background`: messages from agents, bb system notices, and machine
 *   notices sent on the person's behalf by scripts and plugins (PR watchers,
 *   automations, board updates), plus the turns they started.
 */
export type TimelineTrack = "chat" | "background";

// Scripts and plugins that send through `bb thread tell` arrive with
// initiator "user". They mark themselves with a leading `[tag]` on the first
// line (`[pr-watch]`, `[board]`, `[bb automation due:…]`).
const MACHINE_NOTICE_TAG_PATTERN = /^\[[^\]\n]{1,120}\]/u;

export function isBackgroundUserMessage(
  row: TimelineUserConversationRow,
): boolean {
  if (row.initiator === "agent" || row.initiator === "system") {
    return row.systemMessageKind !== "child-needs-attention";
  }
  return MACHINE_NOTICE_TAG_PATTERN.test(row.text);
}

export interface SplitTimelineTracksOptions {
  /**
   * True when the loaded rows start at the beginning of the thread. The
   * thread's first message is its task, so it always stays in chat.
   */
  includesThreadStart: boolean;
}

export interface TimelineTrackSplit {
  chat: TimelineRow[];
  background: TimelineRow[];
  backgroundMessageCount: number;
}

function isUserConversationRow(
  row: TimelineRow,
): row is TimelineUserConversationRow {
  return row.kind === "conversation" && row.role === "user";
}

/**
 * Splits top-level timeline rows into the two tracks. A turn belongs to the
 * background track only when every user message in it is a background
 * message, so a person's steer into a background turn pulls the whole turn
 * into chat. Rows outside any turn stay in chat.
 */
export function splitTimelineTracks(
  rows: readonly TimelineRow[],
  { includesThreadStart }: SplitTimelineTracksOptions,
): TimelineTrackSplit {
  const backgroundUserRowIds = new Set<string>();
  const chatTurnIds = new Set<string>();
  const backgroundTurnIds = new Set<string>();
  let isFirstUserRow = includesThreadStart;

  for (const row of rows) {
    if (!isUserConversationRow(row)) continue;
    const isBackground = !isFirstUserRow && isBackgroundUserMessage(row);
    isFirstUserRow = false;
    if (isBackground) {
      backgroundUserRowIds.add(row.id);
      if (row.turnId !== null) backgroundTurnIds.add(row.turnId);
    } else if (row.turnId !== null) {
      chatTurnIds.add(row.turnId);
    }
  }

  const chat: TimelineRow[] = [];
  const background: TimelineRow[] = [];
  for (const row of rows) {
    const isBackground = isUserConversationRow(row)
      ? backgroundUserRowIds.has(row.id)
      : row.turnId !== null &&
        backgroundTurnIds.has(row.turnId) &&
        !chatTurnIds.has(row.turnId);
    (isBackground ? background : chat).push(row);
  }

  return {
    chat,
    background,
    backgroundMessageCount: backgroundUserRowIds.size,
  };
}
