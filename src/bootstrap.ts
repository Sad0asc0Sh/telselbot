import { one, query, type Env } from "./core";

// Fresh deployments only. Never infer the version of a populated database.
export async function bootstrap(e: Env, migrations: [string, string][]) {
  const ready = () =>
    one(e, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'");
  if (await ready()) return;
  if (
    await one(
      e,
      `SELECT 1 FROM sqlite_master WHERE type='table'
    AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name!='d1_migrations'`,
    )
  ) {
    if (await ready()) return;
    throw new Error(
      "Nonempty database. Check DB binding and apply D1 migrations.",
    );
  }
  const statements = [
    query(
      e,
      `CREATE TABLE IF NOT EXISTS d1_migrations(
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`,
    ),
  ];
  for (const [name, source] of migrations) {
    // Repository migrations are plain SQL without triggers or embedded semicolons.
    for (const sql of source.replace(/^\s*--.*$/gm, "").split(";"))
      if (sql.trim()) statements.push(query(e, sql.trim()));
    statements.push(
      query(e, "INSERT INTO d1_migrations(name) VALUES(?)", name),
    );
  }
  try {
    await e.DB.batch(statements);
  } catch (error) {
    // A competing first request may have committed the whole batch.
    if (!(await ready())) throw error;
  }
}
