import { createHash } from "node:crypto";
import { z } from "zod";
import {
  diffPatchEntrySchema,
  gitFilesResultSchema,
  gitStatusResultSchema,
  type DiffPatchEntry,
  type GitFilesResult,
  type GitStatusResult,
  type WorkspaceDiffTarget,
} from "../contract.js";
import { filesQueryKey, type GitReads, type ReadCacheUse } from "./reads.js";
import type { GitDatabase } from "./storage.js";

const SAVED_AT_REFRESH_MS = 60_000;
const MAX_ENVIRONMENTS = 100;
const KEY_SEPARATOR = "\u0000";

type AvailableFiles = Extract<GitFilesResult, { outcome: "available" }>;
type AvailableStatus = Extract<GitStatusResult, { outcome: "available" }>;
type ReadKind = "files" | "status";

interface KnownFiles {
  revisions: ReadonlyMap<string, string>;
  prefetchPaths: readonly string[];
}

export interface LastKnownGitReads extends GitReads {
  forget(environmentId: string): void;
}

export function hostUnavailableMessage(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const body =
    "body" in error && typeof error.body === "object" && error.body !== null
      ? error.body
      : null;
  const code =
    "code" in error && typeof error.code === "string"
      ? error.code
      : body !== null && "code" in body && typeof body.code === "string"
        ? body.code
        : null;
  if (code !== "host_unavailable") return null;
  if (
    body !== null &&
    "message" in body &&
    typeof body.message === "string" &&
    body.message.length > 0
  ) {
    return body.message;
  }
  return error instanceof Error && error.message.length > 0
    ? error.message
    : "Host is unavailable";
}

function knownFiles(result: AvailableFiles): KnownFiles {
  const inline = new Set(result.initialPatches.map((patch) => patch.path));
  return {
    revisions: new Map(result.files.map((file) => [file.path, file.revision])),
    prefetchPaths: result.files
      .filter((file) => file.loadMode === "auto" && !inline.has(file.path))
      .map((file) => file.path),
  };
}

const savedRowSchema = z.object({
  value: z.string(),
  saved_at: z.number(),
});

export function createLastKnownReads(
  reads: GitReads,
  db: GitDatabase,
  now: () => number = Date.now,
): LastKnownGitReads {
  const upsertRead = db.prepare(
    `INSERT INTO last_known_reads (environment_id, kind, query_key, value, saved_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (environment_id, kind, query_key)
     DO UPDATE SET value = excluded.value, saved_at = excluded.saved_at`,
  );
  const touchRead = db.prepare(
    `UPDATE last_known_reads SET saved_at = ?
     WHERE environment_id = ? AND kind = ? AND query_key = ?`,
  );
  const selectRead = db.prepare(
    `SELECT value, saved_at FROM last_known_reads
     WHERE environment_id = ? AND kind = ? AND query_key = ?`,
  );
  const upsertPatch = db.prepare(
    `INSERT INTO last_known_patches (environment_id, query_key, path, revision, value)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (environment_id, query_key, path)
     DO UPDATE SET revision = excluded.revision, value = excluded.value`,
  );
  const selectPatches = db.prepare(
    `SELECT path, value FROM last_known_patches
     WHERE environment_id = ? AND query_key = ?
       AND path IN (SELECT value FROM json_each(?))`,
  );
  const selectMissingPatches = db
    .prepare(
      `SELECT json_extract(wanted.value, '$[0]') FROM json_each(?) AS wanted
       WHERE NOT EXISTS (
         SELECT 1 FROM last_known_patches
         WHERE environment_id = ? AND query_key = ?
           AND path = json_extract(wanted.value, '$[0]')
           AND revision = json_extract(wanted.value, '$[1]')
       )`,
    )
    .pluck();
  const deleteOutdatedPatches = db.prepare(
    `DELETE FROM last_known_patches
     WHERE environment_id = ? AND query_key = ?
       AND NOT EXISTS (
         SELECT 1 FROM json_each(?) AS kept
         WHERE json_extract(kept.value, '$[0]') = path
           AND json_extract(kept.value, '$[1]') = revision
       )`,
  );
  const deleteEnvironmentReads = db.prepare(
    "DELETE FROM last_known_reads WHERE environment_id = ?",
  );
  const deleteEnvironmentPatches = db.prepare(
    "DELETE FROM last_known_patches WHERE environment_id = ?",
  );
  const pruneReads = db.prepare(
    `DELETE FROM last_known_reads WHERE environment_id NOT IN (
       SELECT environment_id FROM last_known_reads
       GROUP BY environment_id ORDER BY MAX(saved_at) DESC LIMIT ?
     )`,
  );
  const prunePatches = db.prepare(
    `DELETE FROM last_known_patches WHERE environment_id NOT IN (
       SELECT environment_id FROM last_known_reads
     )`,
  );

  const confirmed = new Map<string, { hash: string; at: number }>();
  const files = new Map<string, KnownFiles>();
  const savedEnvironments = new Set<string>();
  const prefetches = new Map<string, { again: boolean }>();

  const prune = db.transaction(() => {
    pruneReads.run(MAX_ENVIRONMENTS);
    prunePatches.run();
  });
  prune();

  function rowKey(environmentId: string, kind: ReadKind, queryKey: string) {
    return [environmentId, kind, queryKey].join(KEY_SEPARATOR);
  }

  function save(
    environmentId: string,
    kind: ReadKind,
    queryKey: string,
    value: AvailableFiles | AvailableStatus,
  ): boolean {
    const json = JSON.stringify(value);
    const hash = createHash("sha256").update(json).digest("base64url");
    const key = rowKey(environmentId, kind, queryKey);
    const known = confirmed.get(key);
    const at = now();
    if (known?.hash === hash) {
      if (at - known.at >= SAVED_AT_REFRESH_MS) {
        touchRead.run(at, environmentId, kind, queryKey);
        confirmed.set(key, { hash, at });
      }
      return false;
    }
    upsertRead.run(environmentId, kind, queryKey, json, at);
    confirmed.set(key, { hash, at });
    if (!savedEnvironments.has(environmentId)) {
      savedEnvironments.add(environmentId);
      prune();
    }
    return true;
  }

  function load(environmentId: string, kind: ReadKind, queryKey: string) {
    const row = selectRead.get(environmentId, kind, queryKey);
    return row === undefined ? null : savedRowSchema.parse(row);
  }

  const saveFiles = db.transaction(
    (environmentId: string, queryKey: string, result: AvailableFiles) => {
      const changed = save(environmentId, "files", queryKey, result);
      if (!changed) return false;
      deleteOutdatedPatches.run(
        environmentId,
        queryKey,
        JSON.stringify(result.files.map((file) => [file.path, file.revision])),
      );
      return true;
    },
  );

  function loadFiles(
    environmentId: string,
    queryKey: string,
  ): { result: AvailableFiles; savedAt: number } | null {
    const row = load(environmentId, "files", queryKey);
    if (row === null) return null;
    const result = gitFilesResultSchema.parse(JSON.parse(row.value));
    if (result.outcome !== "available") return null;
    files.set(rowKey(environmentId, "files", queryKey), knownFiles(result));
    return { result, savedAt: row.saved_at };
  }

  function filesFor(environmentId: string, queryKey: string) {
    const key = rowKey(environmentId, "files", queryKey);
    if (!files.has(key)) loadFiles(environmentId, queryKey);
    return files.get(key);
  }

  const savePatches = db.transaction(
    (environmentId: string, queryKey: string, patches: DiffPatchEntry[]) => {
      const revisions = filesFor(environmentId, queryKey)?.revisions;
      if (revisions === undefined) return;
      for (const patch of patches) {
        const revision = revisions.get(patch.path);
        if (revision === undefined) continue;
        upsertPatch.run(
          environmentId,
          queryKey,
          patch.path,
          revision,
          JSON.stringify(patch),
        );
      }
    },
  );

  function loadPatches(
    environmentId: string,
    queryKey: string,
    paths: readonly string[],
  ): DiffPatchEntry[] | null {
    const rows = z
      .array(z.object({ path: z.string(), value: z.string() }))
      .parse(selectPatches.all(environmentId, queryKey, JSON.stringify(paths)));
    if (rows.length < new Set(paths).size) return null;
    return rows.map((row) => diffPatchEntrySchema.parse(JSON.parse(row.value)));
  }

  function missingPatchPaths(
    environmentId: string,
    queryKey: string,
  ): string[] {
    const known = filesFor(environmentId, queryKey);
    if (known === undefined || known.prefetchPaths.length === 0) return [];
    return z
      .array(z.string())
      .parse(
        selectMissingPatches.all(
          JSON.stringify(
            known.prefetchPaths.map((path) => [
              path,
              known.revisions.get(path),
            ]),
          ),
          environmentId,
          queryKey,
        ),
      );
  }

  async function patches(
    environmentId: string,
    target: WorkspaceDiffTarget,
    ignoreWhitespace: boolean,
    paths: string[],
    cache: ReadCacheUse,
    signal?: AbortSignal,
  ): ReturnType<GitReads["patches"]> {
    const queryKey = filesQueryKey({ target, ignoreWhitespace });
    try {
      const result = await reads.patches(
        environmentId,
        target,
        ignoreWhitespace,
        paths,
        cache,
        signal,
      );
      if (result.outcome === "available") {
        savePatches(environmentId, queryKey, result.patches);
      }
      return result;
    } catch (error) {
      if (hostUnavailableMessage(error) === null) throw error;
      const saved = loadPatches(environmentId, queryKey, paths);
      if (saved === null) throw error;
      return { outcome: "available", patches: saved };
    }
  }

  function prefetchPatches(
    environmentId: string,
    target: WorkspaceDiffTarget,
    ignoreWhitespace: boolean,
  ): void {
    const queryKey = filesQueryKey({ target, ignoreWhitespace });
    const key = rowKey(environmentId, "files", queryKey);
    const running = prefetches.get(key);
    if (running !== undefined) {
      running.again = true;
      return;
    }
    const state = { again: true };
    prefetches.set(key, state);
    void (async () => {
      while (state.again) {
        state.again = false;
        const paths = missingPatchPaths(environmentId, queryKey);
        if (paths.length === 0) continue;
        await patches(environmentId, target, ignoreWhitespace, paths, "shared");
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        if (prefetches.get(key) === state) prefetches.delete(key);
      });
  }

  return {
    ...reads,
    async status(environmentId, mergeBase, cache, signal) {
      const queryKey =
        mergeBase.kind === "environment"
          ? "environment"
          : JSON.stringify(mergeBase.branch ?? null);
      try {
        const result = await reads.status(
          environmentId,
          mergeBase,
          cache,
          signal,
        );
        if (result.outcome === "available") {
          save(environmentId, "status", queryKey, result);
        }
        return result;
      } catch (error) {
        const message = hostUnavailableMessage(error);
        const row =
          message === null ? null : load(environmentId, "status", queryKey);
        if (message === null || row === null) throw error;
        const result = gitStatusResultSchema.parse(JSON.parse(row.value));
        if (result.outcome !== "available") throw error;
        return { ...result, stale: { message, savedAt: row.saved_at } };
      }
    },
    async files(environmentId, target, ignoreWhitespace, cache) {
      const queryKey = filesQueryKey({ target, ignoreWhitespace });
      try {
        const result = await reads.files(
          environmentId,
          target,
          ignoreWhitespace,
          cache,
        );
        if (result.outcome !== "available") return result;
        files.set(rowKey(environmentId, "files", queryKey), knownFiles(result));
        if (saveFiles(environmentId, queryKey, result) && cache === "shared") {
          prefetchPatches(environmentId, target, ignoreWhitespace);
        }
        return result;
      } catch (error) {
        const message = hostUnavailableMessage(error);
        const saved =
          message === null ? null : loadFiles(environmentId, queryKey);
        if (message === null || saved === null) throw error;
        return {
          ...saved.result,
          stale: { message, savedAt: saved.savedAt },
        };
      }
    },
    patches,
    forget(environmentId) {
      deleteEnvironmentReads.run(environmentId);
      deleteEnvironmentPatches.run(environmentId);
      savedEnvironments.delete(environmentId);
      const prefix = `${environmentId}${KEY_SEPARATOR}`;
      for (const map of [confirmed, files, prefetches]) {
        for (const key of map.keys()) {
          if (key.startsWith(prefix)) map.delete(key);
        }
      }
    },
  };
}
