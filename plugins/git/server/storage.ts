import type { BbPluginApi } from "@get-bb/plugin-sdk";

export type GitDatabase = ReturnType<BbPluginApi["storage"]["database"]>;

const GIT_STORAGE_MIGRATIONS = [
  `CREATE TABLE viewed_files (
    environment_id TEXT NOT NULL,
    target_key TEXT NOT NULL,
    path TEXT NOT NULL,
    revision TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (environment_id, target_key, path)
  ) WITHOUT ROWID`,
  `CREATE TABLE last_known_reads (
    environment_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    query_key TEXT NOT NULL,
    value TEXT NOT NULL,
    saved_at INTEGER NOT NULL,
    PRIMARY KEY (environment_id, kind, query_key)
  )`,
  `CREATE TABLE last_known_patches (
    environment_id TEXT NOT NULL,
    query_key TEXT NOT NULL,
    path TEXT NOT NULL,
    revision TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (environment_id, query_key, path)
  )`,
];

export function openGitDatabase(bb: BbPluginApi): GitDatabase {
  const db = bb.storage.database();
  bb.storage.migrate(db, GIT_STORAGE_MIGRATIONS);
  return db;
}
