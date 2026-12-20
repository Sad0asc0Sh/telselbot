import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { Env } from "../src/core";
export function env() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  function stmt(sql: string, args: unknown[] = []) {
    const all = () => {
      const results = db.prepare(sql).all(...(args as never[]));
      return {
        results,
        meta: db
          .prepare(
            "SELECT changes() AS changes,last_insert_rowid() as last_row_id",
          )
          .get(),
        success: true,
      };
    };
    return {
      bind: (...v: unknown[]) => stmt(sql, v),
      run: all,
      all,
      first: (col?: string) => {
        const r = all().results[0];
        return (col ? r?.[col] : r) ?? null;
      },
    };
  }
  const kv = new Map();
  return {
    DB: {
      prepare: stmt,
      async batch(arr: ReturnType<typeof stmt>[]) {
        db.exec("BEGIN");
        try {
          const out = arr.map((s) => s.run());
          db.exec("COMMIT");
          return out;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      },
    },
    CACHE: {
      async get(k: string, fmt?: string) {
        return fmt === "json"
          ? JSON.parse(kv.get(k) ?? "null")
          : (kv.get(k) ?? null);
      },
      async put(k: string, v: string) {
        kv.set(k, v);
      },
      async delete(k: string) {
        kv.delete(k);
      },
    },
    OWNER_ID: "99",
    BOT_USERNAME: "samplebot",
    ADMIN_PASSWORD: randomBytes(16).toString("hex"),
    BOT_TOKEN: "fake",
    ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    WEBHOOK_SECRET: randomBytes(16).toString("hex"),
    PUBLIC_URL: "https://store.example",
  } as unknown as Env;
}
