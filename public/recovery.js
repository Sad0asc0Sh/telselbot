// One authenticated ciphertext. No native archive, name or manifest is public.
const enc = new TextEncoder(),
  dec = new TextDecoder("utf-8", { fatal: true });
const magic = enc.encode("TELSEL01"),
  max = 256 * 1024 ** 2;
const fail = (condition, message = "invalid") => {
  if (!condition) throw Error(message);
};
async function key(password, salt) {
  fail(
    typeof password === "string" && password.length >= 14,
    "archivePassword",
  );
  const base = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: 600000 },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}
async function checkFiles(files) {
  fail(files[0]?.kind === "store" && files[0].id === 0);
  const ids = new Set();
  for (const { id, kind, blob } of files) {
    fail(Number.isSafeInteger(id) && id >= 0 && !ids.has(id) && blob?.size > 0);
    ids.add(id);
    const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    if (kind === "store") {
      fail(id === 0 && blob.size <= 10000000);
      const envelope = JSON.parse(await blob.text());
      fail(envelope.version === 1 && envelope.encrypted?.startsWith("v1."));
    } else if (kind === "profile") {
      fail(id === Number.MAX_SAFE_INTEGER && blob.size <= 65536);
    } else if (kind === "3x-ui") {
      fail(
        blob.size <= 50 * 1024 ** 2 && dec.decode(head) === "SQLite format 3\0",
      );
    } else {
      fail(
        kind === "dn3-ui" &&
          blob.size <= 48 * 1024 ** 2 &&
          head.length >= 4 &&
          [40, 181, 47, 253].every((b, i) => b === head[i]),
      );
    }
  }
}
export async function pack(files, password) {
  await checkFiles(files);
  const meta = enc.encode(
    JSON.stringify(
      files.map(({ id, kind, blob }) => ({ id, kind, size: blob.size })),
    ),
  );
  const length = new ArrayBuffer(4);
  new DataView(length).setUint32(0, meta.length);
  const plain = new Blob([length, meta, ...files.map((f) => f.blob)]);
  fail(meta.length <= 65536 && plain.size + 52 <= max, "large");
  const salt = crypto.getRandomValues(new Uint8Array(16)),
    iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: magic },
    await key(password, salt),
    await plain.arrayBuffer(),
  );
  return new Blob([magic, salt, iv, data], {
    type: "application/octet-stream",
  });
}
export async function unpack(file, password) {
  fail(file.size <= max && file.size > 52, "invalid");
  const head = new Uint8Array(await file.slice(0, 36).arrayBuffer());
  fail(magic.every((v, i) => head[i] === v));
  const material = await key(password, head.slice(8, 24));
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: head.slice(24), additionalData: magic },
      material,
      await file.slice(36).arrayBuffer(),
    );
    const len = new DataView(plain).getUint32(0);
    fail(len <= 65536);
    const meta = JSON.parse(dec.decode(new Uint8Array(plain, 4, len)));
    let pos = 4 + len;
    const files = meta.map(({ id, kind, size }) => {
      fail(
        Number.isSafeInteger(size) &&
          size > 0 &&
          pos + size <= plain.byteLength,
      );
      const blob = new Blob([new Uint8Array(plain, pos, size)]);
      pos += size;
      return { id, kind, blob };
    });
    fail(pos === plain.byteLength);
    await checkFiles(files);
    return files;
  } catch {
    throw Error("archiveInvalid");
  }
}
const form = (file, mapping) => {
  const body = new FormData();
  body.append("file", file.blob, "backup");
  if (mapping) body.append("mapping", JSON.stringify(mapping));
  return body;
};
export async function capture(api, password, progress, includePanels = true) {
  const store = {
    id: 0,
    kind: "store",
    blob: await (await api("backup", undefined, true)).blob(),
  };
  if (!includePanels) return store.blob;
  const plan = await api("recovery-plan", form(store));
  const files = [store];
  for (const p of plan.panels) {
    progress(p.name);
    fail(p.id === p.target, "conflict");
    const blob = await (
      await api("backup?panel=" + p.id, undefined, true)
    ).blob();
    files.push({ id: p.id, kind: p.kind, blob });
    fail(files.reduce((s, f) => s + f.blob.size, 0) <= max, "large");
  }
  return pack(files, password);
}
export async function planRestore(api, archive, password, full) {
  const [store, ...files] = await unpack(archive, password);
  const plan = await api("recovery-plan", form(store));
  const panels = files.filter((f) => f.kind !== "profile");
  fail(
    plan.panels.length === panels.length &&
      plan.panels.every(
        (p, i) => panels[i].id === p.id && panels[i].kind === p.kind,
      ),
    "archiveInvalid",
  );
  if (full)
    fail(
      plan.panels.every((p) => p.target),
      "archiveTargets",
    );
  return {
    ...plan,
    async apply(progress) {
      const post = (id, body) =>
        api("restore?panel=" + id, body, false, {
          "X-Confirm-Restore": "replace",
        });
      if (full)
        fail(
          JSON.stringify((await api("recovery-plan", form(store))).panels) ===
            JSON.stringify(plan.panels),
          "conflict",
        );
      if (full)
        for (const [i, p] of plan.panels.entries()) {
          progress(p.name);
          await post(p.target, form(panels[i]));
        }
      progress("D1");
      await post(0, form(store, full ? plan.panels : undefined));
    },
  };
}
