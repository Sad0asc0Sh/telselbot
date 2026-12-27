import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { capture, pack, unpack, planRestore } from "../../public/recovery.js";

test("offline wizard attaches only matching settings and recovers them on another computer", async () => {
  const src = mkdtempSync(join(tmpdir(), "telsel-source-"));
  const dest = mkdtempSync(join(tmpdir(), "telsel-destination-"));
  const wizard = async (cwd, answers) => {
    const proc = spawn(process.execPath, [resolve("ops/setup.mjs")], {
      cwd,
      windowsHide: true,
      timeout: 15000,
    });
    let out = "",
      err = "";
    proc.stdout.on("data", (b) => {
      out += b;
      if (answers.length) proc.stdin.write(answers.shift() + "\n");
    });
    proc.stderr.on("data", (b) => (err += b));
    const [code] = await once(proc, "exit");
    assert.equal(code, 0, err);
    assert.doesNotMatch(out, /test-only-password/);
  };
  try {
    const pass = "test-only-password";
    await wizard(src, [
      "1",
      "https://api.example.org",
      "99",
      "testbot",
      pass,
    ]);
    const profile = readFileSync(join(src, ".local/settings.json"), "utf8");
    const key = await crypto.subtle.importKey(
      "raw",
      Buffer.from(JSON.parse(profile).ENCRYPTION_KEY, "base64"),
      "AES-GCM",
      false,
      ["encrypt"],
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: Buffer.from("store-snapshot-v1") },
      key,
      Buffer.from("{}"),
    );
    const encrypted = [
      "v1",
      Buffer.from(iv).toString("base64"),
      Buffer.from(ciphertext).toString("base64"),
    ].join(".");
    const backup = await pack(
      [
        {
          id: 0,
          kind: "store",
          blob: new Blob([JSON.stringify({ version: 1, encrypted })]),
        },
      ],
      pass,
    );
    const path = join(src, "backup.telsel");
    writeFileSync(path, Buffer.from(await backup.arrayBuffer()));
    await wizard(src, ["2", path, pass]);
    const full = path + ".full.telsel";
    assert.equal(readFileSync(full).includes(Buffer.from(pass)), false);
    await wizard(dest, ["3", full, pass]);
    assert.equal(
      readFileSync(join(dest, ".local/settings.json"), "utf8"),
      profile,
    );
  } finally {
    for (const dir of [src, dest])
      rmSync(dir, { recursive: true, force: true });
  }
});

test("bundle is authenticated before first import and store restore comes last", async () => {
  const pass = "a strong temporary phrase";
  const storage = [
    new Blob([JSON.stringify({ version: 1, encrypted: "v1.test.abc" })]),
    new Blob(["SQLite format 3\0"]),
    new Blob([new Uint8Array([40, 181, 47, 253])]),
  ];
  const panels = [
    { id: 1, kind: "3x-ui", target: 1 },
    { id: 2, kind: "dn3-ui", target: 2 },
  ];
  const writes = [];
  const api = async (path, body) => {
    if (path === "recovery-plan") return { panels };
    if (path.startsWith("backup"))
      return new Response(storage[Number(path.split("=")[1] || 0)]);
    writes.push(path);
    assert.ok(body.get("file"));
  };
  const bundle = await capture(api, pass, () => {});
  assert.equal((await unpack(bundle, pass)).length, 3);
  await assert.rejects(
    planRestore(api, bundle, pass + "?", true),
    /archiveInvalid/,
  );
  const bad = new Uint8Array(await bundle.arrayBuffer());
  bad[bad.length - 1] ^= 1;
  await assert.rejects(
    planRestore(api, new Blob([bad]), pass, true),
    /archiveInvalid/,
  );
  await assert.rejects(
    pack(
      [
        { id: 0, kind: "store", blob: storage[0] },
        { id: 2, kind: "dn3-ui", blob: new Blob(["html"]) },
      ],
      pass,
    ),
  );
  assert.deepEqual(writes, []);
  const plan = await planRestore(api, bundle, pass, true);
  await plan.apply(() => {});
  assert.deepEqual(writes, [
    "restore?panel=1",
    "restore?panel=2",
    "restore?panel=0",
  ]);
  writes.length = 0;
  const broken = await planRestore(
    async (path, ...rest) => {
      if (path === "restore?panel=2") throw Error("offline");
      return api(path, ...rest);
    },
    bundle,
    pass,
    true,
  );
  await assert.rejects(
    broken.apply(() => {}),
    /offline/,
  );
  assert.deepEqual(writes, ["restore?panel=1"]);
});
