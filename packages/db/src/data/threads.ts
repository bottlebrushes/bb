import { prepareCachedQuery } from "../connection.js";
import { markThreadPruningPolicyWork } from "./thread-pruning-work.js";
import { copyProjectAttachmentOwnership } from "./project-attachments.js";
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  placeholder,
  sql,
  type SQL,
} from "drizzle-orm";
import type {
  JsonObject,
  ReasoningLevel,
  ThreadChangeKind,
  ThreadLifecycleEvent,
  ThreadLifecycleNoopReason,
  ThreadOriginKind,
  ThreadParentNotifications,
  ThreadSearchSourceKind,
  ThreadStatus,
  ThreadVisibility,
} from "@bb/domain";
import {
  evaluateThreadLifecycleEvent,
  threadSearchSourceKindSchema,
} from "@bb/domain";
import type { DbConnection, DbTransaction } from "../connection.js";
import type { DbQueryConnection } from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import {
  environments,
  pendingInteractions,
  projects,
  terminalSessions,
  threadSearchSegments,
  threads,
} from "../schema.js";
import { createThreadId } from "../ids.js";
import { NON_TERMINAL_SESSION_STATUSES } from "./terminal-sessions.js";
import { createOrderKeyBetween } from "./order-keys.js";
import { insertThreadPluginMetadata } from "./thread-plugin-metadata.js";

type ThreadWriteConnection = DbConnection | DbTransaction;

export const THREAD_SEARCH_LIMIT_PER_GROUP_DEFAULT = 20;
export const THREAD_SEARCH_LIMIT_PER_GROUP_MAX = 50;

/** Threads each ranking list contributes to the fused ranking. */
const THREAD_SEARCH_CANDIDATE_LIMIT = 200;
/** Segments read to find the best any-token threads (one thread has many segments). */
const THREAD_SEARCH_ANY_TOKEN_SEGMENT_LIMIT = 600;
/** Reciprocal-rank-fusion offset: higher flattens the gap between ranks. */
const THREAD_SEARCH_RRF_OFFSET = 20;
/** A thread updated now scores up to 1.5x one untouched for months; the boost decays over ~2 weeks. */
const THREAD_SEARCH_RECENCY_BOOST = 0.5;
const THREAD_SEARCH_RECENCY_DECAY_MS = 14 * 24 * 60 * 60 * 1000;
/** The semantic index embeds this many leading characters of each segment. */
export const THREAD_SEARCH_EMBEDDING_TEXT_MAX_CHARS = 1000;
/**
 * Words that carry no topic in requests like "find me the thread where we were
 * setting up nylas": dropped from keyword matching unless the query has nothing else.
 */
const THREAD_SEARCH_STOP_WORDS = new Set(
  (
    "a an the and or of to in on at for with from by about into is are was were be been being " +
    "it its this that these those there here i me my we us our you your he she they them their " +
    "can could would should will shall do does did done doing have has had please lmk " +
    "find found show get give look looking search tell remember where which what when who whom whose how why " +
    "thread threads chat chats conversation convo one ones some any thing things stuff " +
    "making made make working doing using used talking talked discussed " +
    "if then than so just also maybe might no not yes earlier before ago recently"
  ).split(" "),
);
const THREAD_SEARCH_QUERY_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;
const THREAD_SEARCH_HIGHLIGHT_RANGE_LIMIT = 8;
const THREAD_SEARCH_SNIPPET_MAX_CHARS = 160;
const THREAD_SEARCH_SNIPPET_LEAD_CHARS = 40;
const THREAD_SEARCH_SNIPPET_ELLIPSIS = "…";

type ThreadWhere = SQL | undefined;

function nonDeletedThreads(...where: ThreadWhere[]): ThreadWhere {
  return and(...where, isNull(threads.deletedAt));
}

export const liveThread = and(
  isNull(threads.archivedAt),
  isNull(threads.deletedAt),
);

export const threadHoldsEnvironment = or(
  liveThread,
  inArray(threads.status, ["stopping", "active"]),
);

function liveThreads(...where: ThreadWhere[]): ThreadWhere {
  return and(...where, liveThread);
}

function countThreadsWhere(
  db: ThreadWriteConnection,
  where: ThreadWhere,
): number {
  return (
    db.select({ count: count() }).from(threads).where(where).get()?.count ?? 0
  );
}

function listThreadsWhere(
  db: ThreadWriteConnection,
  where: ThreadWhere,
): ThreadRow[] {
  return db.select().from(threads).where(where).all();
}

export interface ThreadSearchHighlightRange {
  start: number;
  end: number;
}

export interface ThreadSearchMatch {
  sourceKind: ThreadSearchSourceKind;
  text: string;
  highlightRanges: ThreadSearchHighlightRange[];
  sourceSeq: number | null;
}

export interface ThreadSearchResult {
  thread: ThreadWithPendingInteractionState;
  matches: ThreadSearchMatch[];
}

export interface ThreadSearchResultGroup {
  total: number;
  results: ThreadSearchResult[];
}

export interface ThreadSearchResults {
  active: ThreadSearchResultGroup;
  archived: ThreadSearchResultGroup;
}

export interface ThreadSearchSemanticMatch {
  threadId: string;
  /** Rowid of the thread's segment closest to the query. */
  segmentRowid: number;
}

export interface SearchThreadsWithPendingInteractionStateArgs {
  query: string;
  limitPerGroup: number;
  /** Threads ranked by embedding similarity to the query, best first, one entry per thread. */
  semanticMatches?: readonly ThreadSearchSemanticMatch[];
  now?: number;
}

/** A segment the semantic index embeds: titles and messages a person typed. */
export interface ThreadSearchEmbeddingSegment {
  rowid: number;
  threadId: string;
  text: string;
}

export interface UpsertThreadTitleSearchSegmentsArgs {
  threadId: string;
  title: string | null;
  titleFallback: string | null;
  updatedAt?: number;
}

export interface UpsertThreadSearchSegmentInput {
  threadId: string;
  sourceKind: ThreadSearchSourceKind;
  sourceKey: string;
  sourceSeq: number | null;
  text: string;
}

export interface UpsertThreadSearchSegmentsArgs {
  segments: readonly UpsertThreadSearchSegmentInput[];
  updatedAt?: number;
}

interface UpsertThreadSearchSegmentArgs extends UpsertThreadSearchSegmentInput {
  id: string;
  updatedAt: number;
}

interface ThreadSearchRankedThread {
  threadId: string;
  /** Best lexical or semantic segment of the thread, when one is known. */
  segmentRowid: number | null;
}

interface ThreadSearchCandidateRow {
  id: string;
  archived: number;
  updatedAt: number;
}

interface ThreadSearchSegmentRow {
  rowid: number;
  sourceKind: string;
  sourceSeq: number | null;
  text: string;
}

interface ThreadSearchSnippet {
  highlightRanges: ThreadSearchHighlightRange[];
  text: string;
}

function buildThreadSearchSegmentId(args: {
  threadId: string;
  sourceKind: ThreadSearchSourceKind;
  sourceKey: string;
}): string {
  return `${args.threadId}:${args.sourceKind}:${args.sourceKey}`;
}

function deleteThreadSearchSegmentById(
  db: ThreadWriteConnection,
  id: string,
): void {
  db.delete(threadSearchSegments).where(eq(threadSearchSegments.id, id)).run();
}

function upsertThreadSearchSegment(
  db: ThreadWriteConnection,
  args: UpsertThreadSearchSegmentArgs,
): void {
  const searchableText = args.text.trim();
  if (searchableText.length === 0) {
    deleteThreadSearchSegmentById(db, args.id);
    return;
  }

  db.insert(threadSearchSegments)
    .values({
      id: args.id,
      threadId: args.threadId,
      sourceKind: args.sourceKind,
      sourceKey: args.sourceKey,
      sourceSeq: args.sourceSeq,
      text: searchableText,
      createdAt: args.updatedAt,
      updatedAt: args.updatedAt,
    })
    .onConflictDoUpdate({
      target: threadSearchSegments.id,
      set: {
        sourceKind: args.sourceKind,
        sourceKey: args.sourceKey,
        sourceSeq: args.sourceSeq,
        text: searchableText,
        updatedAt: args.updatedAt,
      },
    })
    .run();
}

export function upsertThreadSearchSegments(
  db: ThreadWriteConnection,
  args: UpsertThreadSearchSegmentsArgs,
): void {
  const updatedAt = args.updatedAt ?? Date.now();
  for (const segment of args.segments) {
    upsertThreadSearchSegment(db, {
      ...segment,
      id: buildThreadSearchSegmentId(segment),
      updatedAt,
    });
  }
}

function upsertThreadTitleSearchSegments(
  db: ThreadWriteConnection,
  args: UpsertThreadTitleSearchSegmentsArgs,
): void {
  upsertThreadSearchSegments(db, {
    updatedAt: args.updatedAt,
    segments: [
      {
        threadId: args.threadId,
        sourceKind: "title",
        sourceKey: "title",
        sourceSeq: null,
        text: args.title ?? "",
      },
      {
        threadId: args.threadId,
        sourceKind: "title_fallback",
        sourceKey: "title_fallback",
        sourceSeq: null,
        text: args.titleFallback ?? "",
      },
    ],
  });
}

export interface CreateThreadInput {
  projectId: string;
  environmentId?: string | null;
  providerId: string;
  title?: string | null;
  titleFallback?: string | null;
  sectionId?: string | null;
  pinned?: boolean;
  status?: ThreadStatus;
  parentThreadId?: string | null;
  lifecycleOwnerThreadId?: string | null;
  sourceThreadId?: string | null;
  originKind?: ThreadOriginKind | null;
  originPluginId?: string | null;
  pluginMetadata?: { pluginId: string; metadata: JsonObject } | null;
  startupContext?: string;
  visibility?: ThreadVisibility;
  parentNotifications?: ThreadParentNotifications;
}

export class InvalidLifecycleOwnerError extends Error {
  constructor() {
    super("lifecycleOwnerThreadId must reference a live thread");
    this.name = "InvalidLifecycleOwnerError";
  }
}

export function createThread(
  db: DbConnection,
  notifier: DbNotifier,
  input: CreateThreadInput,
) {
  const visibility = input.visibility ?? "visible";
  const now = Date.now();
  const id = createThreadId();
  const originKind = input.originKind ?? null;
  const thread = db.transaction(
    (tx) => {
      if (input.lifecycleOwnerThreadId) {
        const owner = tx
          .select({ id: threads.id })
          .from(threads)
          .innerJoin(projects, eq(projects.id, threads.projectId))
          .where(
            and(
              eq(threads.id, input.lifecycleOwnerThreadId),
              liveThread,
              isNull(projects.deletedAt),
            ),
          )
          .get();
        if (!owner) {
          throw new InvalidLifecycleOwnerError();
        }
      }
      const createdThread = tx
        .insert(threads)
        .values({
          id,
          projectId: input.projectId,
          environmentId: input.environmentId ?? null,
          providerId: input.providerId,
          title: input.title ?? null,
          titleFallback: input.titleFallback ?? null,
          sectionId: input.sectionId ?? null,
          pinnedAt: input.pinned ? now : null,
          pinSortKey: input.pinned
            ? createOrderKeyBetween({
                previousKey: null,
                nextKey: getFirstPinnedThread(tx)?.pinSortKey ?? null,
              })
            : null,
          status: input.status ?? "starting",
          statusChangedAt: now,
          startupContext: input.startupContext ?? null,
          parentThreadId:
            originKind === null ? (input.parentThreadId ?? null) : null,
          sourceThreadId:
            input.sourceThreadId ??
            (originKind === null ? null : (input.parentThreadId ?? null)),
          lifecycleOwnerThreadId: input.lifecycleOwnerThreadId ?? null,
          originKind,
          originPluginId: input.originPluginId ?? null,
          visibility,
          parentNotifications: input.parentNotifications ?? "auto",
          lastReadAt: now,
          latestAttentionAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      if (
        createdThread.originKind === "fork" &&
        createdThread.sourceThreadId !== null
      ) {
        copyProjectAttachmentOwnership(
          tx,
          createdThread.sourceThreadId,
          createdThread.id,
        );
      }
      upsertThreadTitleSearchSegments(tx, {
        threadId: createdThread.id,
        title: createdThread.title,
        titleFallback: createdThread.titleFallback,
        updatedAt: now,
      });
      if (
        input.pluginMetadata !== undefined &&
        input.pluginMetadata !== null &&
        Object.keys(input.pluginMetadata.metadata).length > 0
      ) {
        insertThreadPluginMetadata(tx, {
          threadId: createdThread.id,
          pluginId: input.pluginMetadata.pluginId,
          metadata: input.pluginMetadata.metadata,
        });
      }
      return createdThread;
    },
    { behavior: "immediate" },
  );
  notifier.notifyThread(id, ["thread-created"], {
    projectId: input.projectId,
  });
  notifier.notifyProject(input.projectId, ["threads-changed"]);
  return thread;
}

const prepareGetThread = (db: DbQueryConnection) =>
  db
    .select()
    .from(threads)
    .where(eq(threads.id, placeholder("id")))
    .prepare();

export function getThread(db: ThreadWriteConnection, id: string) {
  return prepareCachedQuery(db, prepareGetThread).get({ id }) ?? null;
}

export interface ThreadMentionRow {
  id: string;
  projectId: string;
  title: string | null;
  titleFallback: string | null;
}

export function listThreadMentionRowsByIds(
  db: DbQueryConnection,
  threadIds: readonly string[],
): ThreadMentionRow[] {
  if (threadIds.length === 0) {
    return [];
  }
  return db
    .select({
      id: threads.id,
      projectId: threads.projectId,
      title: threads.title,
      titleFallback: threads.titleFallback,
    })
    .from(threads)
    .innerJoin(projects, eq(projects.id, threads.projectId))
    .where(
      and(
        inArray(threads.id, [...threadIds]),
        isNull(threads.deletedAt),
        isNull(projects.deletedAt),
      ),
    )
    .all();
}

export interface ListThreadsOptions {
  projectId?: string;
  environmentId?: string;
  hostId?: string;
  archived?: boolean;
  sectionId?: string;
  unsectioned?: boolean;
  parentThreadId?: string;
  hasParent?: boolean;
  sourceThreadId?: string;
  originKind?: ThreadOriginKind;
  originPluginId?: string;
  threadIds?: readonly string[];
  limit?: number;
  offset?: number;
  includeHidden?: boolean;
}

type ThreadRow = typeof threads.$inferSelect;

export interface ListThreadsForProjectsOptions {
  projectIds: readonly string[];
  archived?: boolean;
}

export interface PinThreadArgs {
  pinnedAt?: number;
  threadId: string;
}

export interface UnpinThreadArgs {
  threadId: string;
}

export interface ReorderPinnedThreadArgs {
  db: DbConnection;
  nextThreadId: string | null;
  notifier: DbNotifier;
  previousThreadId: string | null;
  threadId: string;
}

interface ResolvePinnedThreadNeighborArgs {
  movedThreadId: string;
  neighborThreadId: string | null;
  pinnedThreads: readonly ThreadRow[];
}

interface PinThreadMutationResult {
  changed: boolean;
  thread: ThreadRow;
}

type PinnedThreadRootCandidate = Pick<ThreadRow, "id" | "parentThreadId">;

interface FilterVisiblePinnedThreadRootsArgs<
  TThread extends PinnedThreadRootCandidate,
> {
  pinnedThreads: readonly TThread[];
}

export interface ReorderPinnedThreadSuccess {
  kind: "reordered";
  threads: ThreadRow[];
}

export interface ReorderPinnedThreadUnchanged {
  kind: "unchanged";
  threads: ThreadRow[];
}

export interface ReorderPinnedThreadNotFound {
  kind: "not_found";
}

export interface ReorderPinnedThreadNotPinned {
  kind: "not_pinned";
}

export interface ReorderPinnedThreadStaleNeighbor {
  kind: "stale_neighbor";
}

export interface ReorderPinnedThreadInvalidNeighborOrder {
  kind: "invalid_neighbor_order";
}

export type ReorderPinnedThreadResult =
  | ReorderPinnedThreadSuccess
  | ReorderPinnedThreadUnchanged
  | ReorderPinnedThreadNotFound
  | ReorderPinnedThreadNotPinned
  | ReorderPinnedThreadStaleNeighbor
  | ReorderPinnedThreadInvalidNeighborOrder;

function pinnedThreadWhere() {
  return nonDeletedThreads(
    eq(threads.visibility, "visible"),
    isNotNull(threads.pinnedAt),
    isNotNull(threads.pinSortKey),
  );
}

function getFirstPinnedThread(db: DbQueryConnection): ThreadRow | null {
  return (
    db
      .select()
      .from(threads)
      .where(pinnedThreadWhere())
      .orderBy(asc(threads.pinSortKey), asc(threads.id))
      .limit(1)
      .get() ?? null
  );
}

function filterVisiblePinnedThreadRoots<
  TThread extends PinnedThreadRootCandidate,
>({ pinnedThreads }: FilterVisiblePinnedThreadRootsArgs<TThread>): TThread[] {
  const pinnedThreadIds = new Set(pinnedThreads.map((thread) => thread.id));
  return pinnedThreads.filter(
    (thread) =>
      thread.parentThreadId === null ||
      !pinnedThreadIds.has(thread.parentThreadId),
  );
}

export function listActiveVisiblePinnedThreadRoots(
  db: DbQueryConnection,
): ThreadRow[] {
  const pinnedThreads = db
    .select()
    .from(threads)
    .where(liveThreads(pinnedThreadWhere()))
    .orderBy(asc(threads.pinSortKey), asc(threads.id))
    .all();

  return filterVisiblePinnedThreadRoots({ pinnedThreads });
}

function threadWithPendingInteractionBaseQuery(db: DbConnection) {
  return db
    .select({
      ...getTableColumns(threads),
      environmentBranchName: environments.branchName,
      environmentHostId: environments.hostId,
      environmentIsWorktree: environments.isWorktree,
      environmentName: environments.name,
      environmentPath: environments.path,
      environmentProviderId: environments.environmentProviderId,
      hasPendingInteraction: sql<number>`EXISTS (SELECT 1 FROM ${pendingInteractions} WHERE ${pendingInteractions.threadId} = ${threads.id} AND ${pendingInteractions.status} = 'pending')`,
    })
    .from(threads)
    .leftJoin(environments, eq(threads.environmentId, environments.id));
}

export function listActiveVisiblePinnedThreadRootsWithPendingInteractionState(
  db: DbConnection,
): ThreadWithPendingInteractionState[] {
  const pinnedThreads = threadWithPendingInteractionBaseQuery(db)
    .where(liveThreads(pinnedThreadWhere()))
    .orderBy(asc(threads.pinSortKey), asc(threads.id))
    .all()
    .map(toThreadWithPendingInteractionState);

  return filterVisiblePinnedThreadRoots({ pinnedThreads });
}

function resolvePinnedThreadNeighbor(
  args: ResolvePinnedThreadNeighborArgs,
): ThreadRow | null | false {
  if (args.neighborThreadId === null) {
    return null;
  }
  if (args.neighborThreadId === args.movedThreadId) {
    return false;
  }

  return (
    args.pinnedThreads.find((thread) => thread.id === args.neighborThreadId) ??
    false
  );
}

export interface ThreadWithPendingInteractionState extends ThreadRow {
  environmentBranchName: string | null;
  environmentHostId: string | null;
  environmentIsWorktree: boolean | null;
  environmentName: string | null;
  environmentPath: string | null;
  environmentProviderId: string | null;
  hasPendingInteraction: boolean;
}

interface ThreadWithPendingInteractionStateRow extends ThreadRow {
  environmentBranchName: string | null;
  environmentHostId: string | null;
  environmentIsWorktree: boolean | null;
  environmentName: string | null;
  environmentPath: string | null;
  environmentProviderId: string | null;
  hasPendingInteraction: number;
}

export interface ListLiveThreadsInEnvironmentArgs {
  environmentId: string;
}

export interface CountNonDeletedAssignedChildThreadsArgs {
  parentThreadId: string;
}

export interface ListNonDeletedHiddenSourceThreadsArgs {
  sourceThreadId: string;
}

export interface ListUnarchivedAssignedChildThreadsArgs {
  parentThreadId: string;
}

export interface ListNonDeletedChildThreadsArgs {
  parentThreadId: string;
}

export interface MarkThreadDeletedArgs {
  deletedAt?: number;
  threadId: string;
}

export interface ListThreadEnvironmentAssignmentsOnHostArgs {
  hostId: string;
  threadIds: readonly string[];
}

export interface ListHostThreadIdsArgs {
  hostId: string;
}

export interface ListActiveHostThreadsArgs {
  hostId: string;
}

export interface ThreadEnvironmentAssignmentRow {
  environmentId: string;
  threadId: string;
}

interface StatusTransition {
  currentStatus: ThreadStatus;
  isBackgroundTurn: boolean;
  newStatus: ThreadStatus;
  parentThreadId: string | null;
}

function statusTransitionNeedsAttention(args: StatusTransition): boolean {
  if (args.currentStatus === "active" && args.newStatus === "idle") {
    return args.parentThreadId === null && !args.isBackgroundTurn;
  }

  if (args.newStatus !== "error") {
    return false;
  }

  return args.currentStatus === "active" || args.currentStatus === "starting";
}

function buildListThreadsFilters(options: ListThreadsOptions) {
  return [
    options.projectId ? eq(threads.projectId, options.projectId) : undefined,
    options.environmentId
      ? eq(threads.environmentId, options.environmentId)
      : undefined,
    options.hostId ? eq(environments.hostId, options.hostId) : undefined,
    options.threadIds === undefined
      ? undefined
      : inArray(threads.id, [...options.threadIds]),
    options.sectionId ? eq(threads.sectionId, options.sectionId) : undefined,
    options.unsectioned ? isNull(threads.sectionId) : undefined,
    nonDeletedThreads(),
    options.includeHidden ? undefined : eq(threads.visibility, "visible"),
    options.parentThreadId
      ? eq(threads.parentThreadId, options.parentThreadId)
      : undefined,
    options.sourceThreadId
      ? eq(threads.sourceThreadId, options.sourceThreadId)
      : undefined,
    options.originKind ? eq(threads.originKind, options.originKind) : undefined,
    options.originPluginId
      ? eq(threads.originPluginId, options.originPluginId)
      : undefined,
    options.archived === true
      ? isNotNull(threads.archivedAt)
      : options.archived === false
        ? isNull(threads.archivedAt)
        : undefined,
    options.hasParent === true
      ? isNotNull(threads.parentThreadId)
      : options.hasParent === false
        ? isNull(threads.parentThreadId)
        : undefined,
  ].filter((value) => value !== undefined);
}

function buildActiveProjectThreadOrderBy() {
  return [
    asc(threads.projectId),
    ...buildPinnedThreadOrderBy(),
    desc(threads.createdAt),
    desc(threads.id),
  ];
}

function buildPinnedThreadOrderBy() {
  return [
    asc(sql`CASE WHEN ${threads.pinnedAt} IS NOT NULL THEN 0 ELSE 1 END`),
    asc(
      sql`CASE WHEN ${threads.pinnedAt} IS NOT NULL THEN ${threads.pinSortKey} END`,
    ),
    asc(sql`CASE WHEN ${threads.pinnedAt} IS NOT NULL THEN ${threads.id} END`),
  ];
}

function buildListThreadsOrderBy(options: ListThreadsOptions) {
  if (options.archived === true) {
    return [desc(threads.archivedAt), desc(threads.id)];
  }
  return buildActiveProjectThreadOrderBy();
}

function toThreadWithPendingInteractionState(
  row: ThreadWithPendingInteractionStateRow,
): ThreadWithPendingInteractionState {
  const {
    environmentBranchName,
    environmentHostId,
    environmentIsWorktree,
    environmentName,
    environmentPath,
    environmentProviderId,
    hasPendingInteraction,
    ...thread
  } = row;
  return {
    ...thread,
    environmentBranchName,
    environmentHostId,
    environmentIsWorktree,
    environmentName,
    environmentPath,
    environmentProviderId,
    hasPendingInteraction: hasPendingInteraction > 0,
  };
}

function listThreadSearchQueryTokens(query: string): string[] {
  const tokens: string[] = [];
  for (const match of query.matchAll(THREAD_SEARCH_QUERY_TOKEN_PATTERN)) {
    const token = match[0].trim();
    if (token.length > 0) {
      tokens.push(token);
    }
  }
  return tokens;
}

function buildThreadSearchTokenMatchQuery(token: string): string {
  return `"${token.replaceAll('"', '""')}"*`;
}

function listThreadSearchTokenMatchQueries(
  tokens: readonly string[],
): string[] {
  return [...new Set(tokens.map(buildThreadSearchTokenMatchQuery))];
}

function buildThreadSearchAnyTokenMatchQuery(
  tokenMatchQueries: readonly string[],
): string | null {
  if (tokenMatchQueries.length === 0) {
    return null;
  }
  return tokenMatchQueries.join(" OR ");
}

function mergeHighlightRanges(
  ranges: readonly ThreadSearchHighlightRange[],
): ThreadSearchHighlightRange[] {
  const merged: ThreadSearchHighlightRange[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous === undefined || range.start > previous.end) {
      merged.push({ ...range });
      continue;
    }
    previous.end = Math.max(previous.end, range.end);
  }
  return merged.slice(0, THREAD_SEARCH_HIGHLIGHT_RANGE_LIMIT);
}

function findHighlightRanges(args: {
  text: string;
  tokens: readonly string[];
}): ThreadSearchHighlightRange[] {
  const ranges: ThreadSearchHighlightRange[] = [];
  const normalizedText = normalizeThreadSearchHighlightText(args.text);
  const uniqueTokens = [
    ...new Set(
      args.tokens
        .map((token) => normalizeThreadSearchText(token))
        .filter((token) => token.length > 0),
    ),
  ];

  for (const token of uniqueTokens) {
    let offset = 0;
    while (offset < normalizedText.text.length) {
      const start = normalizedText.text.indexOf(token, offset);
      if (start === -1) {
        break;
      }
      const end = start + token.length;
      ranges.push({
        start: normalizedText.originalStarts[start] ?? 0,
        end: normalizedText.originalEnds[end - 1] ?? args.text.length,
      });
      offset = start + token.length;
    }
  }

  return mergeHighlightRanges(
    ranges.sort(
      (left, right) => left.start - right.start || left.end - right.end,
    ),
  );
}

function normalizeThreadSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{Mark}/gu, "")
    .toLocaleLowerCase();
}

function normalizeThreadSearchHighlightText(text: string): {
  originalEnds: number[];
  originalStarts: number[];
  text: string;
} {
  let normalizedText = "";
  const originalStarts: number[] = [];
  const originalEnds: number[] = [];

  for (let index = 0; index < text.length; ) {
    const codePoint = text.codePointAt(index);
    if (codePoint === undefined) {
      break;
    }
    const value = String.fromCodePoint(codePoint);
    const end = index + value.length;
    const normalizedValue = normalizeThreadSearchText(value);
    for (
      let normalizedIndex = 0;
      normalizedIndex < normalizedValue.length;
      normalizedIndex += 1
    ) {
      normalizedText += normalizedValue[normalizedIndex];
      originalStarts.push(index);
      originalEnds.push(end);
    }
    index = end;
  }

  return {
    originalEnds,
    originalStarts,
    text: normalizedText,
  };
}

function isLowSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdbff;
}

function buildThreadSearchSnippet(args: {
  text: string;
  tokens: readonly string[];
}): ThreadSearchSnippet {
  const highlightRanges = findHighlightRanges(args);
  const text = args.text;
  if (text.length <= THREAD_SEARCH_SNIPPET_MAX_CHARS) {
    return { highlightRanges, text };
  }

  const firstRange = highlightRanges[0];
  const anchorStart = firstRange?.start ?? 0;
  const anchorEnd = firstRange?.end ?? 0;
  let start = Math.min(
    Math.max(0, anchorStart - THREAD_SEARCH_SNIPPET_LEAD_CHARS),
    Math.max(0, text.length - THREAD_SEARCH_SNIPPET_MAX_CHARS),
  );
  let end = Math.min(text.length, start + THREAD_SEARCH_SNIPPET_MAX_CHARS);

  if (start > 0) {
    const boundary = text.slice(start, anchorStart).search(/\s/u);
    if (boundary !== -1) {
      start += boundary + 1;
    }
  }
  if (end < text.length) {
    const tailStart = Math.max(anchorEnd, start);
    const boundary = text.slice(tailStart, end).search(/\s\S*$/u);
    if (
      boundary > 0 &&
      end - (tailStart + boundary) <= THREAD_SEARCH_SNIPPET_LEAD_CHARS
    ) {
      end = tailStart + boundary;
    }
  }
  if (start > 0 && start < text.length && isLowSurrogate(text, start)) {
    start += 1;
  }
  if (end > start && end < text.length && isHighSurrogate(text, end - 1)) {
    end -= 1;
  }

  const prefix = start > 0 ? THREAD_SEARCH_SNIPPET_ELLIPSIS : "";
  const suffix = end < text.length ? THREAD_SEARCH_SNIPPET_ELLIPSIS : "";
  const rebasedRanges: ThreadSearchHighlightRange[] = [];
  for (const range of highlightRanges) {
    const rangeStart = Math.max(range.start, start) - start + prefix.length;
    const rangeEnd = Math.min(range.end, end) - start + prefix.length;
    if (rangeEnd > rangeStart) {
      rebasedRanges.push({ start: rangeStart, end: rangeEnd });
    }
  }

  return {
    highlightRanges: rebasedRanges,
    text: `${prefix}${text.slice(start, end)}${suffix}`,
  };
}

function listThreadSearchContentTokens(tokens: readonly string[]): string[] {
  const content = tokens.filter(
    (token) => !THREAD_SEARCH_STOP_WORDS.has(normalizeThreadSearchText(token)),
  );
  return content.length > 0 ? content : [...tokens];
}

/**
 * Threads with a segment holding every token, and those whose title holds
 * every token. A title fallback counts only while the thread has no title.
 * One segment, not the whole thread: a long thread eventually mentions every
 * word of any query.
 */
function listThreadsMatchingAllTokens(
  db: DbConnection,
  allTokensMatchQuery: string,
): {
  /** Each thread's earliest message holding every token; null when only a title does. */
  segmentRowidByThreadId: Map<string, number | null>;
  titleMatchIds: Set<string>;
} {
  const rows = db.all<{
    threadId: string;
    segmentRowid: number;
    isTitle: number;
    titleMatch: number;
  }>(sql`
    SELECT s.thread_id AS threadId, s.rowid AS segmentRowid,
      s.source_kind IN ('title', 'title_fallback', 'summary') AS isTitle,
      s.source_kind = 'title'
        OR (s.source_kind = 'title_fallback' AND COALESCE(t.title, '') = '') AS titleMatch
    FROM thread_search_segments_fts
    JOIN thread_search_segments AS s ON s.rowid = thread_search_segments_fts.rowid
    JOIN threads AS t ON t.id = s.thread_id
    WHERE thread_search_segments_fts MATCH ${allTokensMatchQuery}
    ORDER BY COALESCE(s.source_seq, -1) ASC, s.id ASC
  `);
  const segmentRowidByThreadId = new Map<string, number | null>();
  const titleMatchIds = new Set<string>();
  for (const row of rows) {
    if (row.titleMatch === 1) titleMatchIds.add(row.threadId);
    if (row.isTitle === 1) {
      if (!segmentRowidByThreadId.has(row.threadId)) {
        segmentRowidByThreadId.set(row.threadId, null);
      }
    } else if ((segmentRowidByThreadId.get(row.threadId) ?? null) === null) {
      segmentRowidByThreadId.set(row.threadId, row.segmentRowid);
    }
  }
  return { segmentRowidByThreadId, titleMatchIds };
}

/**
 * Threads ordered by their best BM25 segment for any token. Reads only what a
 * person wrote (titles and their own messages), so agent chatter and relayed
 * `[bb message …]` notes don't outrank the thread the query describes.
 */
function rankThreadsMatchingAnyToken(
  db: DbConnection,
  anyTokenMatchQuery: string,
): ThreadSearchRankedThread[] {
  const rows = db.all<{ threadId: string; segmentRowid: number }>(sql`
    SELECT s.thread_id AS threadId, s.rowid AS segmentRowid
    FROM thread_search_segments_fts
    JOIN thread_search_segments AS s ON s.rowid = thread_search_segments_fts.rowid
    WHERE thread_search_segments_fts MATCH ${anyTokenMatchQuery}
      AND s.source_kind != 'assistant_message'
      AND substr(s.text, 1, 1) != '['
    ORDER BY thread_search_segments_fts.rank
    LIMIT ${THREAD_SEARCH_ANY_TOKEN_SEGMENT_LIMIT}
  `);
  const ranked: ThreadSearchRankedThread[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.threadId)) continue;
    seen.add(row.threadId);
    ranked.push(row);
    if (ranked.length === THREAD_SEARCH_CANDIDATE_LIMIT) break;
  }
  return ranked;
}

/**
 * Reciprocal-rank fusion of the ranking lists, plus a bonus worth a first
 * place for holding every keyword. A thread keeps the segment of the first
 * list that found one, so its excerpt shows the passage that matched.
 */
function fuseThreadSearchRankings(args: {
  rankings: readonly (readonly ThreadSearchRankedThread[])[];
  allTokenSegmentRowids: ReadonlyMap<string, number | null>;
}): Map<string, { score: number; segmentRowid: number | null }> {
  const fused = new Map<
    string,
    { score: number; segmentRowid: number | null }
  >();
  for (const [threadId, segmentRowid] of args.allTokenSegmentRowids) {
    fused.set(threadId, {
      score: 1 / THREAD_SEARCH_RRF_OFFSET,
      segmentRowid,
    });
  }
  for (const ranking of args.rankings) {
    ranking.forEach((entry, rank) => {
      const current = fused.get(entry.threadId);
      const score = 1 / (THREAD_SEARCH_RRF_OFFSET + rank);
      if (current === undefined) {
        fused.set(entry.threadId, {
          score,
          segmentRowid: entry.segmentRowid,
        });
        return;
      }
      current.score += score;
      current.segmentRowid ??= entry.segmentRowid;
    });
  }
  return fused;
}

function listThreadSearchCandidateRows(
  db: DbConnection,
): ThreadSearchCandidateRow[] {
  return db.all<ThreadSearchCandidateRow>(sql`
    SELECT id, archived_at IS NOT NULL AS archived, updated_at AS updatedAt
    FROM threads
    WHERE deleted_at IS NULL AND visibility = 'visible'
  `);
}

/** Per thread, the earliest message segment matching `matchQuery`. */
function listEarliestThreadSearchMessageSegments(
  db: DbConnection,
  args: { threadIds: readonly string[]; matchQuery: string },
): Map<string, ThreadSearchSegmentRow> {
  const rows = db.all<ThreadSearchSegmentRow & { threadId: string }>(sql`
    SELECT s.rowid AS rowid, s.thread_id AS threadId, s.source_kind AS sourceKind,
      s.source_seq AS sourceSeq, s.text AS text
    FROM thread_search_segments_fts
    JOIN thread_search_segments AS s ON s.rowid = thread_search_segments_fts.rowid
    WHERE thread_search_segments_fts MATCH ${args.matchQuery}
      AND s.thread_id IN (${sql.join(
        args.threadIds.map((id) => sql`${id}`),
        sql`, `,
      )})
      AND s.source_kind NOT IN ('title', 'title_fallback', 'summary')
    ORDER BY COALESCE(s.source_seq, -1) ASC, s.id ASC
  `);
  const earliest = new Map<string, ThreadSearchSegmentRow>();
  for (const row of rows) {
    if (!earliest.has(row.threadId)) earliest.set(row.threadId, row);
  }
  return earliest;
}

/**
 * Each thread's matching titles plus one message: the one the ranking found
 * (the earliest holding every token, else the best keyword match or the
 * closest meaning), else the earliest holding any token.
 */
function listThreadSearchMatches(
  db: DbConnection,
  args: {
    ranked: readonly { threadId: string; segmentRowid: number | null }[];
    tokens: readonly string[];
  },
): Map<string, ThreadSearchMatch[]> {
  const threadIds = args.ranked.map((entry) => entry.threadId);
  const matchesByThreadId = new Map<string, ThreadSearchMatch[]>(
    threadIds.map((threadId) => [threadId, []]),
  );
  if (threadIds.length === 0) return matchesByThreadId;
  const threadIdList = sql.join(
    threadIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const titleRows = db.all<ThreadSearchSegmentRow & { threadId: string }>(sql`
    SELECT rowid, thread_id AS threadId, source_kind AS sourceKind,
      source_seq AS sourceSeq, text
    FROM thread_search_segments
    WHERE thread_id IN (${threadIdList})
      AND source_kind IN ('title', 'title_fallback')
  `);
  for (const row of titleRows) {
    const highlightRanges = findHighlightRanges({
      text: row.text,
      tokens: args.tokens,
    });
    if (highlightRanges.length === 0) continue;
    matchesByThreadId.get(row.threadId)?.push({
      sourceKind: threadSearchSourceKindSchema.parse(row.sourceKind),
      text: row.text,
      highlightRanges,
      sourceSeq: row.sourceSeq,
    });
  }

  const tokenMatchQueries = listThreadSearchTokenMatchQueries(args.tokens);
  const rankedRowids = args.ranked.flatMap((entry) =>
    entry.segmentRowid === null ? [] : [entry.segmentRowid],
  );
  const rankedSegments = new Map(
    rankedRowids.length === 0
      ? []
      : db
          .all<ThreadSearchSegmentRow>(
            sql`
              SELECT rowid, source_kind AS sourceKind, source_seq AS sourceSeq, text
              FROM thread_search_segments
              WHERE rowid IN (${sql.join(
                rankedRowids.map((rowid) => sql`${rowid}`),
                sql`, `,
              )})
                AND source_kind NOT IN ('title', 'title_fallback', 'summary')
            `,
          )
          .map((row) => [row.rowid, row]),
  );
  const unresolved = args.ranked.filter(
    (entry) =>
      entry.segmentRowid === null || !rankedSegments.has(entry.segmentRowid),
  );
  const holdingAnyToken =
    unresolved.length === 0 || tokenMatchQueries.length === 0
      ? new Map<string, ThreadSearchSegmentRow>()
      : listEarliestThreadSearchMessageSegments(db, {
          threadIds: unresolved.map((entry) => entry.threadId),
          matchQuery: tokenMatchQueries.join(" OR "),
        });

  for (const entry of args.ranked) {
    const messageRow =
      (entry.segmentRowid === null
        ? undefined
        : rankedSegments.get(entry.segmentRowid)) ??
      holdingAnyToken.get(entry.threadId);
    if (messageRow === undefined) continue;
    const snippet = buildThreadSearchSnippet({
      text: messageRow.text,
      tokens: args.tokens,
    });
    matchesByThreadId.get(entry.threadId)?.push({
      sourceKind: threadSearchSourceKindSchema.parse(messageRow.sourceKind),
      text: snippet.text,
      highlightRanges: snippet.highlightRanges,
      sourceSeq: messageRow.sourceSeq,
    });
  }
  return matchesByThreadId;
}

function hydrateThreadSearchGroup(
  db: DbConnection,
  args: {
    ranked: readonly { threadId: string; segmentRowid: number | null }[];
    total: number;
    tokens: readonly string[];
  },
): ThreadSearchResultGroup {
  const threadsById = new Map(
    args.ranked.length === 0
      ? []
      : threadWithPendingInteractionBaseQuery(db)
          .where(
            nonDeletedThreads(
              inArray(
                threads.id,
                args.ranked.map((entry) => entry.threadId),
              ),
            ),
          )
          .all()
          .map(toThreadWithPendingInteractionState)
          .map((thread) => [thread.id, thread]),
  );
  const matchesByThreadId = listThreadSearchMatches(db, args);
  const results: ThreadSearchResult[] = [];
  for (const entry of args.ranked) {
    const thread = threadsById.get(entry.threadId);
    if (thread === undefined) continue;
    results.push({
      thread,
      matches: matchesByThreadId.get(entry.threadId) ?? [],
    });
  }
  return { total: args.total, results };
}

/**
 * Ranks threads for a query by fusing three lists: threads holding every
 * keyword, threads whose own words best match any keyword (BM25), and threads
 * the caller found by meaning (`semanticMatches`). Threads whose title holds
 * every keyword stay on top. Filler words are dropped from keyword matching,
 * so "find the thread where we set up nylas" searches for "set up nylas".
 * Recently updated threads get a modest boost.
 */
export function searchThreadsWithPendingInteractionState(
  db: DbConnection,
  args: SearchThreadsWithPendingInteractionStateArgs,
): ThreadSearchResults {
  const tokens = listThreadSearchContentTokens(
    listThreadSearchQueryTokens(args.query),
  );
  const tokenMatchQueries = listThreadSearchTokenMatchQueries(tokens);
  const anyTokenMatchQuery =
    buildThreadSearchAnyTokenMatchQuery(tokenMatchQueries);
  const semanticMatches = args.semanticMatches ?? [];
  if (anyTokenMatchQuery === null && semanticMatches.length === 0) {
    return {
      active: { total: 0, results: [] },
      archived: { total: 0, results: [] },
    };
  }
  const limitPerGroup = Math.min(
    Math.max(args.limitPerGroup, 1),
    THREAD_SEARCH_LIMIT_PER_GROUP_MAX,
  );

  const allTokens =
    anyTokenMatchQuery === null
      ? {
          segmentRowidByThreadId: new Map<string, number | null>(),
          titleMatchIds: new Set<string>(),
        }
      : listThreadsMatchingAllTokens(db, tokenMatchQueries.join(" AND "));
  const fused = fuseThreadSearchRankings({
    rankings: [
      anyTokenMatchQuery === null
        ? []
        : rankThreadsMatchingAnyToken(db, anyTokenMatchQuery),
      semanticMatches.slice(0, THREAD_SEARCH_CANDIDATE_LIMIT),
    ],
    allTokenSegmentRowids: allTokens.segmentRowidByThreadId,
  });
  const now = args.now ?? Date.now();
  const scored = listThreadSearchCandidateRows(db).flatMap((row) => {
    const entry = fused.get(row.id);
    if (entry === undefined) return [];
    const ageMs = Math.max(0, now - row.updatedAt);
    return [
      {
        threadId: row.id,
        archived: row.archived === 1,
        titleMatch: allTokens.titleMatchIds.has(row.id),
        updatedAt: row.updatedAt,
        segmentRowid: entry.segmentRowid,
        score:
          entry.score *
          (1 +
            THREAD_SEARCH_RECENCY_BOOST *
              Math.exp(-ageMs / THREAD_SEARCH_RECENCY_DECAY_MS)),
      },
    ];
  });
  scored.sort(
    (left, right) =>
      Number(right.titleMatch) - Number(left.titleMatch) ||
      (left.titleMatch && right.titleMatch
        ? 0
        : right.score - left.score) ||
      right.updatedAt - left.updatedAt ||
      (left.threadId < right.threadId ? 1 : -1),
  );
  const active = scored.filter((entry) => !entry.archived);
  const archived = scored.filter((entry) => entry.archived);

  return {
    active: hydrateThreadSearchGroup(db, {
      ranked: active.slice(0, limitPerGroup),
      total: active.length,
      tokens,
    }),
    archived: hydrateThreadSearchGroup(db, {
      ranked: archived.slice(0, limitPerGroup),
      total: archived.length,
      tokens,
    }),
  };
}

/** Embeddable segments with a rowid above `afterRowid`, oldest first. */
export function listThreadSearchEmbeddingSegmentsAfter(
  db: DbConnection,
  args: { afterRowid: number; limit: number },
): ThreadSearchEmbeddingSegment[] {
  return db.all<ThreadSearchEmbeddingSegment>(sql`
    SELECT rowid, thread_id AS threadId,
      substr(text, 1, ${THREAD_SEARCH_EMBEDDING_TEXT_MAX_CHARS}) AS text
    FROM thread_search_segments
    WHERE rowid > ${args.afterRowid}
      AND (
        source_kind IN ('title', 'title_fallback', 'summary')
        OR (source_kind = 'user_message' AND substr(text, 1, 1) != '[')
      )
    ORDER BY rowid
    LIMIT ${args.limit}
  `);
}

/**
 * Title segments of threads updated at or after `updatedSince`: titles are
 * rewritten in place (same rowid), so the index re-embeds them when their
 * thread changes. Inclusive, because several updates can share a millisecond.
 */
export function listThreadTitleEmbeddingSegmentsUpdatedSince(
  db: DbConnection,
  updatedSince: number,
): ThreadSearchEmbeddingSegment[] {
  return db.all<ThreadSearchEmbeddingSegment>(sql`
    SELECT s.rowid AS rowid, s.thread_id AS threadId, s.text AS text
    FROM threads AS t
    JOIN thread_search_segments AS s ON s.thread_id = t.id
    WHERE t.updated_at >= ${updatedSince}
      AND s.source_kind IN ('title', 'title_fallback')
  `);
}

export function getLatestThreadUpdatedAt(db: DbConnection): number {
  return (
    db.get<{ updatedAt: number | null }>(
      sql`SELECT max(updated_at) AS updatedAt FROM threads`,
    )?.updatedAt ?? 0
  );
}

/** A thread whose people-typed messages changed since its search summary was written. */
export interface ThreadSearchSummaryCandidate {
  threadId: string;
}

/**
 * Threads with a message someone typed after their summary was written (or no
 * summary yet) that have been quiet since `idleBefore`, most recently active
 * first. Running threads wait until their turn ends.
 */
export function listThreadsNeedingSearchSummary(
  db: DbConnection,
  args: { idleBefore: number; limit: number },
): ThreadSearchSummaryCandidate[] {
  return db.all<ThreadSearchSummaryCandidate>(sql`
    SELECT t.id AS threadId
    FROM threads AS t
    LEFT JOIN thread_search_segments AS summary
      ON summary.thread_id = t.id
      AND summary.source_kind = 'summary'
      AND summary.source_key = 'summary'
    WHERE t.deleted_at IS NULL
      AND t.visibility = 'visible'
      AND t.status != 'active'
      AND t.updated_at < ${args.idleBefore}
      AND EXISTS (
        SELECT 1 FROM thread_search_segments AS s
        WHERE s.thread_id = t.id
          AND s.source_kind = 'user_message'
          AND s.updated_at > COALESCE(summary.updated_at, 0)
          AND substr(s.text, 1, 1) != '['
      )
    ORDER BY t.updated_at DESC
    LIMIT ${args.limit}
  `);
}

/** What a summary is written from: the title, what the person asked, and how it ended. */
export interface ThreadSearchSummarySource {
  title: string | null;
  firstMessage: string | null;
  /** The latest messages someone typed, oldest first, excluding the first. */
  recentMessages: string[];
  lastReply: string | null;
}

export function getThreadSearchSummarySource(
  db: DbConnection,
  args: { threadId: string; recentMessageLimit: number; maxChars: number },
): ThreadSearchSummarySource {
  const thread = db.get<{ title: string | null }>(sql`
    SELECT COALESCE(NULLIF(title, ''), title_fallback) AS title
    FROM threads WHERE id = ${args.threadId}
  `);
  const human = sql`
    thread_id = ${args.threadId}
    AND source_kind = 'user_message'
    AND substr(text, 1, 1) != '['
  `;
  const first = db.get<{ rowid: number; text: string }>(sql`
    SELECT rowid, substr(text, 1, ${args.maxChars}) AS text
    FROM thread_search_segments WHERE ${human}
    ORDER BY COALESCE(source_seq, -1) ASC LIMIT 1
  `);
  const recent = db.all<{ text: string }>(sql`
    SELECT substr(text, 1, ${args.maxChars}) AS text
    FROM thread_search_segments
    WHERE ${human} AND rowid != ${first?.rowid ?? -1}
    ORDER BY COALESCE(source_seq, -1) DESC LIMIT ${args.recentMessageLimit}
  `);
  const lastReply = db.get<{ text: string }>(sql`
    SELECT substr(text, 1, ${args.maxChars}) AS text
    FROM thread_search_segments
    WHERE thread_id = ${args.threadId} AND source_kind = 'assistant_message'
    ORDER BY COALESCE(source_seq, -1) DESC LIMIT 1
  `);
  return {
    title: thread?.title ?? null,
    firstMessage: first?.text ?? null,
    recentMessages: recent.map((row) => row.text).reverse(),
    lastReply: lastReply?.text ?? null,
  };
}

/** Stores the thread's search summary and returns it for the semantic index. */
export function upsertThreadSearchSummary(
  db: DbConnection,
  args: { threadId: string; text: string; updatedAt?: number },
): ThreadSearchEmbeddingSegment | null {
  upsertThreadSearchSegments(db, {
    updatedAt: args.updatedAt,
    segments: [
      {
        threadId: args.threadId,
        sourceKind: "summary",
        sourceKey: "summary",
        sourceSeq: null,
        text: args.text,
      },
    ],
  });
  return (
    db.get<ThreadSearchEmbeddingSegment>(sql`
      SELECT rowid, thread_id AS threadId,
        substr(text, 1, ${THREAD_SEARCH_EMBEDDING_TEXT_MAX_CHARS}) AS text
      FROM thread_search_segments
      WHERE thread_id = ${args.threadId}
        AND source_kind = 'summary' AND source_key = 'summary'
    `) ?? null
  );
}

/** How `countThreads` buckets its result; omitted asks for the total only. */
export type CountThreadsGroupBy = "host" | "provider" | "project";

export interface CountThreadsOptions {
  status?: ThreadStatus;
  hostId?: string;
  providerId?: string;
  projectId?: string;
  /**
   * `{ kind: "root" }` counts threads with no parent, `{ kind: "id" }` counts
   * one parent's children, and omitting the option does not filter on
   * parentage. Three states, three shapes — a nullable string would have made
   * "no parent" and "no filter" the same value.
   */
  parent?: { kind: "root" } | { kind: "id"; parentThreadId: string };
  groupBy?: CountThreadsGroupBy;
  /** Archived rows are excluded unless this is true; deleted rows always are. */
  includeArchived?: boolean;
  /** Hidden rows are excluded unless this is true. */
  includeHidden?: boolean;
}

export interface ThreadCountGroupRow {
  /** The host/provider/project id, or null for threads that have none. */
  key: string | null;
  count: number;
}

export interface CountThreadsResult {
  total: number;
  /** Present exactly when `groupBy` was asked for. */
  groups?: ThreadCountGroupRow[];
}

/**
 * `SELECT count(*)` over threads, optionally grouped. Backs `bb thread count`,
 * which answers "how many" in the database instead of paging threads into
 * memory to count them. The host filter and the `host` grouping both need the
 * environment row, so they join it; every other shape reads `threads` alone.
 * (Limiters do not use this: reconciling several pools needs the rows, which
 * is `listRunningThreads`' job.)
 */
export function countThreads(
  db: DbQueryConnection,
  options: CountThreadsOptions,
): CountThreadsResult {
  const needsEnvironmentJoin =
    options.hostId !== undefined || options.groupBy === "host";
  const filters = [
    nonDeletedThreads(),
    options.includeArchived === true ? undefined : isNull(threads.archivedAt),
    options.includeHidden === true
      ? undefined
      : eq(threads.visibility, "visible"),
    options.status !== undefined
      ? eq(threads.status, options.status)
      : undefined,
    options.providerId !== undefined
      ? eq(threads.providerId, options.providerId)
      : undefined,
    options.projectId !== undefined
      ? eq(threads.projectId, options.projectId)
      : undefined,
    options.parent === undefined
      ? undefined
      : options.parent.kind === "root"
        ? isNull(threads.parentThreadId)
        : eq(threads.parentThreadId, options.parent.parentThreadId),
    options.hostId !== undefined
      ? eq(environments.hostId, options.hostId)
      : undefined,
  ].filter((value) => value !== undefined);

  const groupColumn =
    options.groupBy === "host"
      ? environments.hostId
      : options.groupBy === "provider"
        ? threads.providerId
        : options.groupBy === "project"
          ? threads.projectId
          : null;

  if (groupColumn === null) {
    const base = db.select({ value: count() }).from(threads).$dynamic();
    const joined = needsEnvironmentJoin
      ? base.leftJoin(environments, eq(environments.id, threads.environmentId))
      : base;
    return { total: joined.where(and(...filters)).get()?.value ?? 0 };
  }

  const base = db
    .select({ key: groupColumn, value: count() })
    .from(threads)
    .$dynamic();
  const joined = needsEnvironmentJoin
    ? base.leftJoin(environments, eq(environments.id, threads.environmentId))
    : base;
  const rows = joined
    .where(and(...filters))
    .groupBy(groupColumn)
    .all();
  const groups = rows.map((row) => ({
    key: row.key ?? null,
    count: row.value,
  }));
  return {
    total: groups.reduce((sum, group) => sum + group.count, 0),
    groups,
  };
}

/**
 * The statuses that occupy capacity. A `starting` thread is provisioning or
 * cold-starting and a `active` one is executing a turn; both hold a real slot
 * on a real machine. `idle` deliberately does not — an idle thread has a
 * session but is consuming nothing — and `pending`, `stopping` and `error` are
 * not running work either.
 */
const OCCUPYING_THREAD_STATUSES: readonly ThreadStatus[] = [
  "starting",
  "active",
];

/**
 * One thread currently occupying capacity: its id, and the machine that id is
 * occupying.
 */
export interface RunningThreadRow {
  id: string;
  /** The machine it runs on, or null while no environment has been chosen. */
  hostId: string | null;
}

/**
 * Every thread currently occupying capacity.
 *
 * `countThreads` answers "how many", which holds one pool but cannot say which
 * threads make it up — so a limiter over several pools (all hosts, one host)
 * had to issue a count per pool and could not reconcile them. The rows answer
 * every such question at once, and the set is bounded by what is actually
 * running: a handful of rows, not a page of threads.
 *
 * The row is deliberately just `{ id, hostId }`. `hostId` is here because a
 * per-host pool cannot be derived from an id without a query per row; anything
 * else a caller needs it fetches by id, which keeps this from accreting a
 * projection of the threads table.
 *
 * Archived and deleted rows are excluded because neither runs: archival stops
 * a thread once its undo grace expires, and a soft-deleted row is gone. Hidden threads are NOT excluded —
 * visibility is a UI fact and a hidden thread burns a slot like any other, so
 * hiding it here would under-report real occupancy.
 *
 * `threads_archived_status_idx` (archived_at, status) serves this directly:
 * `archived_at IS NULL` is the leading equality and the status set is the
 * range that follows.
 */
export function listRunningThreads(db: DbQueryConnection): RunningThreadRow[] {
  return db
    .select({
      id: threads.id,
      hostId: environments.hostId,
    })
    .from(threads)
    .leftJoin(environments, eq(environments.id, threads.environmentId))
    .where(
      and(
        liveThreads(),
        inArray(threads.status, [...OCCUPYING_THREAD_STATUSES]),
      ),
    )
    .orderBy(asc(threads.id))
    .all()
    .map((row) => ({ ...row, hostId: row.hostId ?? null }));
}

const ARCHIVED_TEARDOWN_THREAD_STATUSES: readonly ThreadStatus[] = [
  "pending",
  "starting",
  "active",
  "stopping",
];

export interface ArchivedTeardownThreadRow {
  archivedAt: number | null;
  environmentId: string | null;
  id: string;
  status: ThreadStatus;
}

export function listArchivedThreadsPendingTeardown(
  db: DbQueryConnection,
): ArchivedTeardownThreadRow[] {
  const selection = {
    archivedAt: threads.archivedAt,
    environmentId: threads.environmentId,
    id: threads.id,
    status: threads.status,
  };
  const archived = and(
    isNotNull(threads.archivedAt),
    isNull(threads.deletedAt),
  );
  return db
    .select(selection)
    .from(threads)
    .where(
      and(
        archived,
        inArray(threads.status, [...ARCHIVED_TEARDOWN_THREAD_STATUSES]),
      ),
    )
    .union(
      db
        .select(selection)
        .from(threads)
        .where(
          and(
            archived,
            inArray(
              threads.id,
              db
                .select({ threadId: terminalSessions.threadId })
                .from(terminalSessions)
                .where(
                  inArray(
                    terminalSessions.status,
                    NON_TERMINAL_SESSION_STATUSES,
                  ),
                ),
            ),
          ),
        ),
    )
    .all();
}

export function listThreadsWithPendingInteractionState(
  db: DbConnection,
  options: ListThreadsOptions,
): ThreadWithPendingInteractionState[] {
  if (options.threadIds?.length === 0) return [];
  let query = threadWithPendingInteractionBaseQuery(db)
    .where(and(...buildListThreadsFilters(options)))
    .orderBy(...buildListThreadsOrderBy(options))
    .$dynamic();
  if (options.limit !== undefined) {
    query = query.limit(options.limit);
  }
  if (options.offset !== undefined) {
    query = query.offset(options.offset);
  }
  const rows = query.all();

  return rows.map(toThreadWithPendingInteractionState);
}

export function hasActiveThreadAttention(db: DbConnection): boolean {
  const unreadThread = or(
    isNull(threads.lastReadAt),
    lt(threads.lastReadAt, threads.latestAttentionAt),
  );

  const row = db
    .select({ id: threads.id })
    .from(threads)
    .leftJoin(
      pendingInteractions,
      and(
        eq(pendingInteractions.threadId, threads.id),
        eq(pendingInteractions.status, "pending"),
      ),
    )
    .where(
      liveThreads(
        eq(threads.visibility, "visible"),
        or(unreadThread, isNotNull(pendingInteractions.id)),
      ),
    )
    .limit(1)
    .get();

  return row !== undefined;
}

export function listThreadsWithPendingInteractionStateForProjects(
  db: DbConnection,
  options: ListThreadsForProjectsOptions,
): ThreadWithPendingInteractionState[] {
  if (options.projectIds.length === 0) {
    return [];
  }

  const rows = threadWithPendingInteractionBaseQuery(db)
    .where(
      and(
        inArray(threads.projectId, [...options.projectIds]),
        ...buildListThreadsFilters(options),
      ),
    )
    .orderBy(...buildListThreadsOrderBy(options))
    .all();

  return rows.map(toThreadWithPendingInteractionState);
}

export function listLiveThreadsInEnvironment(
  db: ThreadWriteConnection,
  args: ListLiveThreadsInEnvironmentArgs,
): ThreadRow[] {
  return db
    .select()
    .from(threads)
    .where(liveThreads(eq(threads.environmentId, args.environmentId)))
    .orderBy(desc(threads.createdAt))
    .all();
}

export function countNonDeletedAssignedChildThreads(
  db: DbConnection,
  args: CountNonDeletedAssignedChildThreadsArgs,
): number {
  return countThreadsWhere(
    db,
    nonDeletedThreads(eq(threads.parentThreadId, args.parentThreadId)),
  );
}

export function listUnarchivedAssignedChildThreads(
  db: ThreadWriteConnection,
  args: ListUnarchivedAssignedChildThreadsArgs,
): ThreadRow[] {
  return listThreadsWhere(
    db,
    liveThreads(eq(threads.parentThreadId, args.parentThreadId)),
  );
}

export function listNonDeletedHiddenSourceThreads(
  db: ThreadWriteConnection,
  args: ListNonDeletedHiddenSourceThreadsArgs,
): ThreadRow[] {
  return listThreadsWhere(
    db,
    nonDeletedThreads(
      eq(threads.sourceThreadId, args.sourceThreadId),
      eq(threads.visibility, "hidden"),
    ),
  );
}

export function listNonDeletedChildThreads(
  db: ThreadWriteConnection,
  args: ListNonDeletedChildThreadsArgs,
): ThreadRow[] {
  return listThreadsWhere(
    db,
    nonDeletedThreads(eq(threads.parentThreadId, args.parentThreadId)),
  );
}

export function listThreadEnvironmentAssignmentsOnHost(
  db: DbConnection,
  args: ListThreadEnvironmentAssignmentsOnHostArgs,
): ThreadEnvironmentAssignmentRow[] {
  if (args.threadIds.length === 0) {
    return [];
  }

  return db
    .select({
      threadId: threads.id,
      environmentId: environments.id,
    })
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(
      and(
        inArray(threads.id, [...args.threadIds]),
        eq(environments.hostId, args.hostId),
      ),
    )
    .all();
}

export function listExistingThreadIds(
  db: DbQueryConnection,
  threadIds: string[],
): string[] {
  if (threadIds.length === 0) {
    return [];
  }
  return db
    .select({ id: threads.id })
    .from(threads)
    .where(inArray(threads.id, threadIds))
    .all()
    .map((row) => row.id);
}

export function listHostThreadIds(
  db: DbConnection,
  args: ListHostThreadIdsArgs,
): string[] {
  return db
    .select({ id: threads.id })
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(eq(environments.hostId, args.hostId))
    .all()
    .map((row) => row.id);
}

export function listActiveHostThreads(
  db: DbConnection,
  args: ListActiveHostThreadsArgs,
): ThreadRow[] {
  return db
    .select(getTableColumns(threads))
    .from(threads)
    .innerJoin(environments, eq(threads.environmentId, environments.id))
    .where(
      nonDeletedThreads(
        eq(environments.hostId, args.hostId),
        eq(threads.status, "active"),
      ),
    )
    .all();
}

export function pinThread(
  db: ThreadWriteConnection,
  notifier: DbNotifier,
  args: PinThreadArgs,
) {
  const result = db.transaction(
    (tx): PinThreadMutationResult | null => {
      const existing =
        tx.select().from(threads).where(eq(threads.id, args.threadId)).get() ??
        null;
      if (!existing || existing.deletedAt !== null) {
        return null;
      }
      if (existing.pinnedAt !== null && existing.pinSortKey !== null) {
        return { changed: false, thread: existing };
      }

      const firstPinnedThread = getFirstPinnedThread(tx);
      const pinSortKey = createOrderKeyBetween({
        previousKey: null,
        nextKey: firstPinnedThread?.pinSortKey ?? null,
      });
      const now = Date.now();
      const updated = tx
        .update(threads)
        .set({
          pinnedAt: args.pinnedAt ?? now,
          pinSortKey,
          updatedAt: now,
        })
        .where(nonDeletedThreads(eq(threads.id, args.threadId)))
        .returning()
        .get();
      return updated ? { changed: true, thread: updated } : null;
    },
    { behavior: "immediate" },
  );

  if (result?.changed) {
    notifier.notifyThread(args.threadId, ["pin-state-changed"], {
      projectId: result.thread.projectId,
    });
  }
  return result?.thread ?? null;
}

export function unpinThread(
  db: ThreadWriteConnection,
  notifier: DbNotifier,
  args: UnpinThreadArgs,
) {
  const result = db.transaction(
    (tx): PinThreadMutationResult | null => {
      const existing =
        tx.select().from(threads).where(eq(threads.id, args.threadId)).get() ??
        null;
      if (!existing || existing.deletedAt !== null) {
        return null;
      }
      if (existing.pinnedAt === null && existing.pinSortKey === null) {
        return { changed: false, thread: existing };
      }

      const updated = tx
        .update(threads)
        .set({
          pinnedAt: null,
          pinSortKey: null,
          updatedAt: Date.now(),
        })
        .where(nonDeletedThreads(eq(threads.id, args.threadId)))
        .returning()
        .get();
      return updated ? { changed: true, thread: updated } : null;
    },
    { behavior: "immediate" },
  );

  if (result?.changed) {
    notifier.notifyThread(args.threadId, ["pin-state-changed"], {
      projectId: result.thread.projectId,
    });
  }
  return result?.thread ?? null;
}

export function reorderPinnedThread({
  db,
  nextThreadId,
  notifier,
  previousThreadId,
  threadId,
}: ReorderPinnedThreadArgs): ReorderPinnedThreadResult {
  const result = db.transaction(
    (tx): ReorderPinnedThreadResult => {
      const movedThread =
        tx.select().from(threads).where(eq(threads.id, threadId)).get() ?? null;
      if (!movedThread || movedThread.deletedAt !== null) {
        return { kind: "not_found" };
      }
      if (movedThread.pinnedAt === null || movedThread.pinSortKey === null) {
        return { kind: "not_pinned" };
      }

      const currentThreads = listActiveVisiblePinnedThreadRoots(tx);
      const currentIndex = currentThreads.findIndex(
        (thread) => thread.id === threadId,
      );
      if (currentIndex === -1) {
        return { kind: "stale_neighbor" };
      }
      const previousThread = resolvePinnedThreadNeighbor({
        movedThreadId: threadId,
        neighborThreadId: previousThreadId,
        pinnedThreads: currentThreads,
      });
      const nextThread = resolvePinnedThreadNeighbor({
        movedThreadId: threadId,
        neighborThreadId: nextThreadId,
        pinnedThreads: currentThreads,
      });
      if (previousThread === false || nextThread === false) {
        return { kind: "stale_neighbor" };
      }
      if (
        previousThread?.pinSortKey === null ||
        nextThread?.pinSortKey === null
      ) {
        return { kind: "stale_neighbor" };
      }
      if (
        previousThread !== null &&
        nextThread !== null &&
        previousThread.pinSortKey >= nextThread.pinSortKey
      ) {
        return { kind: "invalid_neighbor_order" };
      }

      const currentPreviousThreadId =
        currentThreads[currentIndex - 1]?.id ?? null;
      const currentNextThreadId = currentThreads[currentIndex + 1]?.id ?? null;
      if (
        currentPreviousThreadId === previousThreadId &&
        currentNextThreadId === nextThreadId
      ) {
        return {
          kind: "unchanged",
          threads: currentThreads,
        };
      }

      const pinSortKey = createOrderKeyBetween({
        previousKey: previousThread?.pinSortKey ?? null,
        nextKey: nextThread?.pinSortKey ?? null,
      });
      const updated = tx
        .update(threads)
        .set({ pinSortKey, updatedAt: Date.now() })
        .where(and(eq(threads.id, threadId), pinnedThreadWhere()))
        .returning({ id: threads.id })
        .get();
      if (!updated) {
        return { kind: "stale_neighbor" };
      }

      return {
        kind: "reordered",
        threads: listActiveVisiblePinnedThreadRoots(tx),
      };
    },
    { behavior: "immediate" },
  );

  if (result.kind === "reordered") {
    const reorderedThread = result.threads.find(
      (thread) => thread.id === threadId,
    );
    if (reorderedThread) {
      notifier.notifyThread(threadId, ["pin-state-changed"], {
        projectId: reorderedThread.projectId,
      });
    }
  }
  return result;
}

export interface UpdateThreadInput {
  environmentId?: string | null;
  sectionId?: string | null;
  lastReadAt?: number | null;
  parentThreadId?: string | null;
  title?: string | null;
  visibility?: ThreadVisibility;
  parentNotifications?: ThreadParentNotifications;
}

export function updateThread(
  db: ThreadWriteConnection,
  notifier: DbNotifier,
  id: string,
  input: UpdateThreadInput,
) {
  const now = Date.now();
  const existing = db.select().from(threads).where(eq(threads.id, id)).get();
  if (!existing) {
    return null;
  }
  const changes: ThreadChangeKind[] = [];
  if ("title" in input || "sectionId" in input) changes.push("title-changed");
  if ("lastReadAt" in input) changes.push("read-state-changed");
  if ("visibility" in input && input.visibility !== existing.visibility) {
    changes.push("title-changed");
  }
  if (
    "parentNotifications" in input &&
    input.parentNotifications !== existing.parentNotifications
  ) {
    changes.push("title-changed");
  }
  if (
    "parentThreadId" in input &&
    input.parentThreadId !== existing.parentThreadId
  ) {
    changes.push("parent-changed");
  }
  if (
    "environmentId" in input &&
    input.environmentId !== existing.environmentId
  ) {
    changes.push("environment-changed");
  }

  const set: Partial<typeof threads.$inferInsert> = { updatedAt: now };
  if ("title" in input) set.title = input.title;
  if ("sectionId" in input) {
    set.sectionId = input.sectionId;
  }
  if ("environmentId" in input) set.environmentId = input.environmentId;
  if ("lastReadAt" in input) {
    set.lastReadAt = input.lastReadAt;
  }
  if ("parentThreadId" in input) set.parentThreadId = input.parentThreadId;
  if ("visibility" in input) set.visibility = input.visibility;
  if ("parentNotifications" in input) {
    set.parentNotifications = input.parentNotifications;
  }

  const updated = db
    .update(threads)
    .set(set)
    .where(eq(threads.id, id))
    .returning()
    .get();
  if (updated && "title" in input) {
    upsertThreadTitleSearchSegments(db, {
      threadId: updated.id,
      title: updated.title,
      titleFallback: updated.titleFallback,
      updatedAt: now,
    });
  }
  if (updated && changes.length > 0) {
    notifier.notifyThread(id, changes, {
      projectId: existing.projectId,
    });
  }
  return updated ?? null;
}

export interface ThreadExecutionOverride {
  modelOverride: string | null;
  reasoningLevelOverride: ReasoningLevel | null;
}

export function getThreadExecutionOverride(
  db: ThreadWriteConnection,
  id: string,
): ThreadExecutionOverride | null {
  const row = db
    .select({
      modelOverride: threads.modelOverride,
      reasoningLevelOverride: threads.reasoningLevelOverride,
    })
    .from(threads)
    .where(eq(threads.id, id))
    .get();
  return row ?? null;
}

export interface SetThreadExecutionOverrideInput {
  threadId: string;
  modelOverride?: string | null;
  reasoningLevelOverride?: ReasoningLevel | null;
}

export function setThreadExecutionOverride(
  db: ThreadWriteConnection,
  input: SetThreadExecutionOverrideInput,
) {
  const set: Partial<typeof threads.$inferInsert> = { updatedAt: Date.now() };
  if ("modelOverride" in input) {
    set.modelOverride = input.modelOverride;
  }
  if ("reasoningLevelOverride" in input) {
    set.reasoningLevelOverride = input.reasoningLevelOverride;
  }
  const updated = db
    .update(threads)
    .set(set)
    .where(eq(threads.id, input.threadId))
    .returning()
    .get();
  return updated ?? null;
}

export interface SetThreadStartupContextInput {
  threadId: string;
  startupContext: string | null;
}

export function setThreadStartupContext(
  db: ThreadWriteConnection,
  input: SetThreadStartupContextInput,
) {
  return (
    db
      .update(threads)
      .set({
        startupContext: input.startupContext,
        updatedAt: Date.now(),
      })
      .where(eq(threads.id, input.threadId))
      .returning()
      .get() ?? null
  );
}

export function getThreadStartupContext(
  db: DbQueryConnection,
  threadId: string,
): string | null {
  return (
    db
      .select({ startupContext: threads.startupContext })
      .from(threads)
      .where(eq(threads.id, threadId))
      .get()?.startupContext ?? null
  );
}

export function deleteThread(
  db: ThreadWriteConnection,
  notifier: DbNotifier,
  id: string,
) {
  const existing = db.select().from(threads).where(eq(threads.id, id)).get();
  if (!existing) return false;
  if (
    db
      .select({ id: threads.id })
      .from(threads)
      .where(eq(threads.lifecycleOwnerThreadId, id))
      .limit(1)
      .get()
  )
    return false;
  db.delete(threads).where(eq(threads.id, id)).run();
  notifier.notifyThread(id, ["thread-deleted"], {
    projectId: existing.projectId,
  });
  notifier.notifyProject(existing.projectId, ["threads-changed"]);
  return true;
}

export function listThreadAncestors(
  db: DbQueryConnection,
  threadIds: readonly string[],
): Array<{ threadId: string; ancestorIds: string[] }> {
  if (threadIds.length === 0) return [];
  const rows = db.all<{ id: string; parentId: string | null }>(sql`
    WITH RECURSIVE chain(id, parent_id) AS (
      SELECT id, parent_thread_id FROM threads WHERE ${inArray(threads.id, [...threadIds])}
      UNION
      SELECT t.id, t.parent_thread_id FROM threads t JOIN chain c ON t.id = c.parent_id
    )
    SELECT id, parent_id AS parentId FROM chain
  `);
  const parentById = new Map(rows.map((row) => [row.id, row.parentId]));
  const result: Array<{ threadId: string; ancestorIds: string[] }> = [];
  for (const threadId of new Set(threadIds)) {
    if (!parentById.has(threadId)) continue;
    const ancestorIds: string[] = [];
    let parentId = parentById.get(threadId) ?? null;
    while (
      parentId !== null &&
      parentById.has(parentId) &&
      parentId !== threadId &&
      !ancestorIds.includes(parentId)
    ) {
      ancestorIds.push(parentId);
      parentId = parentById.get(parentId) ?? null;
    }
    result.push({ threadId, ancestorIds });
  }
  return result;
}

export interface ListThreadDescendantsOptions {
  includeArchived: boolean;
  includeHidden: boolean;
}

export function listThreadDescendants(
  db: DbQueryConnection,
  threadIds: readonly string[],
  options: ListThreadDescendantsOptions,
): Array<{ threadId: string; descendantIds: string[] }> {
  if (threadIds.length === 0) return [];
  const rows = db.all<{
    id: string;
    parentId: string | null;
    archived: number;
    hidden: number;
  }>(sql`
    WITH RECURSIVE tree(id, parent_id, archived, hidden) AS (
      SELECT id, parent_thread_id, archived_at IS NOT NULL, visibility = 'hidden' FROM threads
      WHERE ${inArray(threads.id, [...threadIds])} AND deleted_at IS NULL
      UNION
      SELECT t.id, t.parent_thread_id, t.archived_at IS NOT NULL, t.visibility = 'hidden'
      FROM threads t JOIN tree ON t.parent_thread_id = tree.id
      WHERE t.deleted_at IS NULL
    )
    SELECT id, parent_id AS parentId, archived, hidden FROM tree
  `);
  const omittedIds = new Set(
    rows
      .filter(
        (row) =>
          (!options.includeArchived && row.archived === 1) ||
          (!options.includeHidden && row.hidden === 1),
      )
      .map((row) => row.id),
  );
  const childIdsByParent = new Map<string, string[]>();
  for (const row of rows) {
    if (row.parentId === null) continue;
    const siblings = childIdsByParent.get(row.parentId);
    if (siblings === undefined) childIdsByParent.set(row.parentId, [row.id]);
    else if (!siblings.includes(row.id)) siblings.push(row.id);
  }
  const knownIds = new Set(rows.map((row) => row.id));
  const result: Array<{ threadId: string; descendantIds: string[] }> = [];
  for (const threadId of new Set(threadIds)) {
    if (!knownIds.has(threadId)) continue;
    const visited = new Set([threadId]);
    const descendantIds: string[] = [];
    for (let index = -1; index < descendantIds.length; index += 1) {
      const parentId = index < 0 ? threadId : descendantIds[index]!;
      for (const childId of childIdsByParent.get(parentId) ?? []) {
        if (visited.has(childId)) continue;
        visited.add(childId);
        descendantIds.push(childId);
      }
    }
    result.push({
      threadId,
      descendantIds: descendantIds.filter((id) => !omittedIds.has(id)),
    });
  }
  return result;
}

function lifecycleThreadTreeIds(seed: SQL): SQL {
  return sql`(WITH RECURSIVE owned(id) AS (
    ${seed} UNION SELECT t.id FROM threads t JOIN owned ON t.lifecycle_owner_thread_id = owned.id
  ) SELECT id FROM owned)`;
}

function lifecycleThreadTreeIdsForThread(threadId: string): SQL {
  return lifecycleThreadTreeIds(sql`SELECT ${threadId}`);
}

function deletionThreadTreeIds(seed: SQL): SQL {
  return sql`(WITH RECURSIVE descendants(id) AS (
    ${seed} UNION SELECT t.id FROM threads t JOIN descendants
      ON t.lifecycle_owner_thread_id = descendants.id OR t.parent_thread_id = descendants.id
  ) SELECT id FROM descendants)`;
}

function deletionThreadTreeIdsForThread(threadId: string): SQL {
  return deletionThreadTreeIds(sql`SELECT ${threadId}`);
}

export function deletionThreadTreeIdsForProject(projectId: string): SQL {
  return deletionThreadTreeIds(
    sql`SELECT id FROM threads WHERE project_id = ${projectId}`,
  );
}

export function listLifecycleThreadDependents(
  db: DbQueryConnection,
  id: string,
) {
  return db
    .select()
    .from(threads)
    .where(eq(threads.lifecycleOwnerThreadId, id))
    .all();
}

export function listThreadDeletionTree(db: DbQueryConnection, id: string) {
  return db
    .select()
    .from(threads)
    .where(inArray(threads.id, deletionThreadTreeIdsForThread(id)))
    .all();
}

export function markThreadDeleted(
  db: ThreadWriteConnection,
  notifier: DbNotifier,
  args: MarkThreadDeletedArgs,
) {
  const updated = db
    .update(threads)
    .set({
      deletedAt: args.deletedAt ?? Date.now(),
      updatedAt: Date.now(),
    })
    .where(
      and(
        inArray(threads.id, deletionThreadTreeIdsForThread(args.threadId)),
        isNull(threads.deletedAt),
      ),
    )
    .returning()
    .all();
  for (const thread of updated) {
    notifier.notifyThread(thread.id, ["thread-deleted"], {
      projectId: thread.projectId,
    });
    notifier.notifyProject(thread.projectId, ["threads-changed"]);
  }
  return (
    updated.find((thread) => thread.id === args.threadId) ??
    getThread(db, args.threadId)
  );
}

export function markThreadStorageDeleted(
  db: ThreadWriteConnection,
  args: { threadId: string },
) {
  return (
    db
      .update(threads)
      .set({ storageDeletedAt: Date.now() })
      .where(eq(threads.id, args.threadId))
      .returning()
      .get() ?? null
  );
}

export function archiveThread(
  db: ThreadWriteConnection,
  notifier: DbNotifier,
  id: string,
) {
  const now = Date.now();
  const updated = db.transaction((tx) => {
    const archived = tx
      .update(threads)
      .set({ archivedAt: now, updatedAt: now })
      .where(
        and(
          inArray(threads.id, lifecycleThreadTreeIdsForThread(id)),
          liveThread,
        ),
      )
      .returning()
      .all();
    markThreadPruningPolicyWork(
      tx,
      archived.map((thread) => thread.id),
      "rate-limits",
    );
    return archived;
  });
  for (const thread of updated) {
    notifier.notifyThread(thread.id, ["archived-changed"], {
      projectId: thread.projectId,
    });
  }
  const root = updated.find((thread) => thread.id === id) ?? getThread(db, id);
  return root?.deletedAt === null ? root : null;
}

export function unarchiveThread(
  db: DbConnection,
  notifier: DbNotifier,
  id: string,
) {
  const updated = db.transaction(
    (tx) => {
      const current = getThread(tx, id);
      if (current?.deletedAt !== null) return null;
      if (current.lifecycleOwnerThreadId) {
        const owner = getThread(tx, current.lifecycleOwnerThreadId);
        if (!owner || owner.archivedAt !== null || owner.deletedAt !== null)
          return null;
      }
      const now = Date.now();
      const unarchived = tx
        .update(threads)
        .set({ archivedAt: null, updatedAt: now })
        .where(and(eq(threads.id, id), isNotNull(threads.archivedAt)))
        .returning()
        .get();
      if (unarchived)
        markThreadPruningPolicyWork(tx, [unarchived.id], "rate-limits");
      return unarchived;
    },
    { behavior: "immediate" },
  );
  if (updated) {
    notifier.notifyThread(id, ["archived-changed"], {
      projectId: updated.projectId,
    });
  }
  return updated ?? null;
}

export type ApplyThreadLifecycleEventNoopReason =
  | ThreadLifecycleNoopReason
  | "not-found"
  | "cas-conflict";

export type ApplyThreadLifecycleEventOutcome =
  | { applied: true; thread: ThreadRow }
  | {
      applied: false;
      detail: string;
      reason: ApplyThreadLifecycleEventNoopReason;
    };

export interface ApplyThreadLifecycleEventArgs {
  event: ThreadLifecycleEvent;
  /**
   * The turn that ends with this event only answered background messages
   * (agents, bb notices, machine notices), so finishing it does not mark the
   * thread unread. A failure still does.
   */
  isBackgroundTurn?: boolean;
  threadId: string;
}

interface ThreadLifecycleEventNotAppliedErrorArgs {
  detail: string;
  reason: ApplyThreadLifecycleEventNoopReason;
}

export class ThreadLifecycleEventNotAppliedError extends Error {
  readonly detail: string;
  readonly reason: ApplyThreadLifecycleEventNoopReason;

  constructor(args: ThreadLifecycleEventNotAppliedErrorArgs) {
    super(
      `Thread lifecycle event not applied (${args.reason}): ${args.detail}`,
    );
    this.name = "ThreadLifecycleEventNotAppliedError";
    this.detail = args.detail;
    this.reason = args.reason;
  }
}

export function requireThreadLifecycleEventApplied(
  outcome: ApplyThreadLifecycleEventOutcome,
) {
  if (!outcome.applied) {
    throw new ThreadLifecycleEventNotAppliedError(outcome);
  }
  return outcome.thread;
}

export function applyThreadLifecycleEventInTransaction(
  db: DbTransaction,
  args: ApplyThreadLifecycleEventArgs,
): ApplyThreadLifecycleEventOutcome {
  const thread = db
    .select()
    .from(threads)
    .where(eq(threads.id, args.threadId))
    .get();
  if (!thread) {
    return {
      applied: false,
      detail: `thread not found: ${args.threadId}`,
      reason: "not-found",
    };
  }

  const evaluation = evaluateThreadLifecycleEvent({
    event: args.event,
    thread,
  });
  if ("noop" in evaluation) {
    return {
      applied: false,
      detail: evaluation.detail,
      reason: evaluation.noop,
    };
  }

  const now = Date.now();
  const set: Partial<typeof threads.$inferInsert> = {
    status: evaluation.to,
    statusChangedAt: now,
    updatedAt: now,
  };
  if (evaluation.to === "idle" && thread.environmentId !== null) {
    set.startupContext = null;
  }
  if (
    statusTransitionNeedsAttention({
      currentStatus: thread.status,
      isBackgroundTurn: args.isBackgroundTurn === true,
      newStatus: evaluation.to,
      parentThreadId: thread.parentThreadId,
    })
  ) {
    set.latestAttentionAt = now;
  }

  const updated = db
    .update(threads)
    .set(set)
    .where(
      and(eq(threads.id, args.threadId), eq(threads.status, thread.status)),
    )
    .returning()
    .get();
  if (!updated) {
    return {
      applied: false,
      detail: `status changed from ${thread.status} while applying ${args.event.type}`,
      reason: "cas-conflict",
    };
  }
  return { applied: true, thread: updated };
}

export function applyThreadLifecycleEvent(
  db: DbConnection,
  args: ApplyThreadLifecycleEventArgs,
): ApplyThreadLifecycleEventOutcome {
  return db.transaction(
    (tx) => applyThreadLifecycleEventInTransaction(tx, args),
    { behavior: "immediate" },
  );
}
