import { listStoredTurnClientRequestRows, type DbQueryConnection } from "@bb/db";
import { isBackgroundTurnRequest, turnRequestEventDataSchema } from "@bb/domain";

/**
 * True when every message the turn took in (its start and any steers) is a
 * background message, matching the timeline's Background track. The turn
 * that answers the thread's first message never counts: that message is the
 * thread's task.
 */
export function isStoredBackgroundTurn(
  db: DbQueryConnection,
  args: { threadId: string; turnId: string },
): boolean {
  const { requests, firstThreadRequestSequence } =
    listStoredTurnClientRequestRows(db, args);
  if (requests.length === 0) return false;
  return requests.every((row) => {
    if (row.sequence === firstThreadRequestSequence) return false;
    let data: unknown;
    try {
      data = JSON.parse(row.data);
    } catch {
      return false;
    }
    const request = turnRequestEventDataSchema.safeParse(data);
    return request.success && isBackgroundTurnRequest(request.data);
  });
}
