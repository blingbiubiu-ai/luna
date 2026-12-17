import type { Database } from "bun:sqlite";
import { readMigrationFiles } from "drizzle-orm/migrator";

/** Returns true only for an empty database. Never upgrades an unknown schema. */
export function assertDatabaseBaseline(sqlite: Database, migrationsFolder: string): boolean {
  const migrations = readMigrationFiles({ migrationsFolder });
  const baseline = migrations[0];
  if (!baseline) throw new Error("Luna database baseline is missing");
  const tables = sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  if (tables.length === 0) return true;
  if (tables.some(table => table.name === "__drizzle_migrations")) {
    const first = sqlite.query("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at LIMIT 1")
      .get() as { hash: string; created_at: number } | null;
    if (first?.hash === baseline.hash && first.created_at === baseline.folderMillis) {
      const latest = sqlite.query("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1")
        .get() as { created_at: number };
      const v2 = migrations[1];
      const v3 = migrations[2];
      if (v2 && v3 && latest.created_at > v2.folderMillis && latest.created_at < v3.folderMillis) {
        throw new Error(
          "database_v3_migration_incomplete: finish migrations through 0006 with release 95fc20f " +
          "before using the consolidated v3 migration. The database has not been modified.",
        );
      }
      return false;
    }
  }
  throw new Error(
    "database_baseline_mismatch: this build initializes new Luna databases only. " +
    "Back up the existing database, then use `luna service db reset --home <Service home> --yes` to create a fresh database.",
  );
}
