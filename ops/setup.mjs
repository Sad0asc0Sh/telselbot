import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { randomBytes } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { pack, unpack } from "../public/recovery.js";

const file = ".local/settings.json";
mkdirSync(".local", { recursive: true, mode: 0o700 });
let muted = false;
const output = new Writable({
  write(data, _, done) {
    if (!muted) process.stdout.write(data);
    done();
  },
});
const rl = createInterface({
  input: process.stdin,
  output,
  terminal: !!process.stdin.isTTY,
});
async function ask(prompt, hidden = false) {
  process.stdout.write(prompt + " ");
  muted = hidden;
  try {
    return (await rl.question("")).trim();
  } finally {
    muted = false;
    if (hidden) process.stdout.write("\n");
  }
}
const save = (profile) => {
  writeFileSync(file, JSON.stringify(profile, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  console.log("Saved " + file + ". Keep offline and private.");
};
try {
  const action = await ask(
    "1 New setup | 2 Attach settings to backup | 3 Recover settings from backup",
  );
  if (action !== "2" && existsSync(file))
    throw Error("Existing settings protected. Use a fresh project directory.");
  if (action === "1") {
    const PUBLIC_URL = await ask("Worker origin (https://...):");
    const OWNER_ID = await ask("Telegram owner ID:");
    const BOT_TOKEN = await ask("Bot token (hidden):", true);
    const ADMIN_PASSWORD = await ask(
      "Admin password, 14+ characters (hidden):",
      true,
    );
    if (
      !/^https:\/\//.test(PUBLIC_URL) ||
      new URL(PUBLIC_URL).origin !== PUBLIC_URL ||
      !/^\d+$/.test(OWNER_ID) ||
      !BOT_TOKEN ||
      ADMIN_PASSWORD.length < 14
    )
      throw Error("Invalid settings");
    save({
      PUBLIC_URL,
      OWNER_ID,
      BOT_TOKEN,
      ADMIN_PASSWORD,
      WEBHOOK_SECRET: randomBytes(32).toString("base64url"),
      ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
  } else if (["2", "3"].includes(action)) {
    const path = (await ask("Path to .telsel file:")).replace(/^"|"$/g, "");
    const password = await ask("Archive password (hidden):", true);
    const files = await unpack(new Blob([readFileSync(path)]), password);
    const existing = files.find((f) => f.kind === "profile");
    if (action === "2") {
      if (existing) throw Error("Settings already attached");
      const data = readFileSync(file);
      const key = Buffer.from(JSON.parse(data).ENCRYPTION_KEY, "base64");
      const [ver, iv, body] = JSON.parse(
        await files[0].blob.text(),
      ).encrypted.split(".");
      if (ver !== "v1" || key.length !== 32) throw Error("Invalid profile");
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: Buffer.from(iv, "base64"),
          additionalData: Buffer.from("store-snapshot-v1"),
        },
        await crypto.subtle.importKey("raw", key, "AES-GCM", false, [
          "decrypt",
        ]),
        Buffer.from(body, "base64"),
      );
      files.push({
        kind: "profile",
        id: Number.MAX_SAFE_INTEGER,
        blob: new Blob([data]),
      });
      const archive = await pack(files, password);
      const dest = path + ".full.telsel";
      writeFileSync(dest, new Uint8Array(await archive.arrayBuffer()), {
        flag: "wx",
        mode: 0o600,
      });
      console.log("Private recovery bundle saved to " + dest);
    } else {
      if (!existing) throw Error("No settings attached");
      save(JSON.parse(await existing.blob.text()));
    }
  } else throw Error("Unknown option");
} finally {
  rl.close();
}
