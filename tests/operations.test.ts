import { afterEach, it, expect, vi } from "vitest";
import { env } from "./env";
import { panels, seed } from "./panels";
import { DAY, rows, required, run, user } from "../src/core";
import { adjust } from "../src/financial";
import { checkout } from "../src/payments";
import { finalizePaidOrder, links, service } from "../src/payments/fulfill";
import { activate } from "../src/services/dns";
import { saveSettings } from "../src/config/settings-schema";
import { scheduled } from "../src/services/cron";
import { processUpdate } from "../src/telegram/bot";
import { ThreeXUI } from "../src/providers/threexui";
import { app } from "../src";
import { sendBackup } from "../src/services/backup";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function store(bundle = true) {
  const e = env(),
    mock = panels();
  await seed(e, bundle);
  await adjust(e, 1, 500, "seed");
  await saveSettings(e, { backup_enabled: false });
  return { e, ...mock };
}
it("resumes after a failed reset without adding quota or extending pending DNS twice", async () => {
  const { e, calls } = await store();
  const o = await checkout(e, 1, { method: "wallet", plan: 1, key: "new" });
  const reset = vi
    .spyOn(ThreeXUI.prototype, "resetUsage")
    .mockRejectedValueOnce(new Error("offline"));
  const renewal = await checkout(e, 1, {
    method: "wallet",
    subscription: o.id,
    key: "renew",
    mode: "carry",
  });
  expect(renewal.status).toBe("failed");
  expect((await finalizePaidOrder(e, renewal.id, true)).status).toBe(
    "fulfilled",
  );
  expect(reset).toHaveBeenCalledTimes(2);
  expect(calls.filter((x) => x.path.includes("/clients/update/"))).toHaveLength(
    1,
  );
  expect((await links(e, o.id))[0].duration_days).toBe(60);
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 300,
  });
});
it("recovers a partially created multi-inbound client by stable subId", async () => {
  const { api, calls } = panels();
  api.mockResolvedValueOnce(
    Response.json({
      success: true,
      obj: { client: { email: "u", subId: "own" }, inboundIds: [1, 2] },
    }),
  );
  const p = new ThreeXUI(
    "https://vpn.example/x",
    "test",
    "https://sub.example",
  );
  expect(await p.recoverCreate("u", "own", [1, 2, 3])).toBe(true);
  expect(calls[0]).toMatchObject({
    path: "/clients/u/attach",
    body: { inboundIds: [3] },
  });
});
it("releases expired DNS addresses and never replays the same scheduled slot", async () => {
  const { e, clients, calls } = await store(false);
  const o = await checkout(e, 1, { method: "wallet", plan: 1, key: "new" });
  await activate(e, o.id, 1, "198.51.100.7");
  clients[0].expires = "2021-01-02";
  clients[0].blocked = true;
  await run(
    e,
    "UPDATE subscription_links SET expires_at=?",
    Date.now() - 12 * DAY,
  );
  const tick = Math.floor(Date.now() / 1200000) * 1200000;
  await scheduled(e, tick);
  await scheduled(e, tick);
  expect((await service(e, o.id)).status).toBe("deleted");
  expect(clients).toHaveLength(0);
  expect(calls.filter((x) => x.method === "DELETE")).toHaveLength(1);
});
it("chunks broadcasts with a durable cursor and checks live health", async () => {
  const { e, calls } = await store();
  for (let i = 2; i <= 11; i++) await user(e, i, "U" + i);
  await run(e, "INSERT INTO broadcasts(body) VALUES('Hello')");
  const tick = Math.floor(Date.now() / 1200000) * 1200000 + 600000;
  await scheduled(e, tick);
  expect(await required(e, "SELECT cursor FROM broadcasts")).toEqual({
    cursor: 8,
  });
  await scheduled(e, tick + 1200000);
  expect(await required(e, "SELECT status FROM broadcasts")).toEqual({
    status: "done",
  });
  expect(calls.filter((x) => x.path.endsWith("sendMessage"))).toHaveLength(11);
});
it("processes a webhook checkout across a KV cache miss and a repeated button press", async () => {
  const { e, calls } = await store();
  const cb = async (id: number, data: string) =>
    processUpdate(e, {
      update_id: id,
      callback_query: {
        data,
        from: { id: 1 },
        id: String(id),
        message: { from: { id: 99 }, chat: { id: 1 } },
      },
    });
  await cb(50, "choose:1");
  await e.CACHE.delete("fsm:1:telegram:50");
  await cb(51, "pay:wallet:49");
  expect(await rows(e, "SELECT id FROM orders")).toHaveLength(0);
  await cb(52, "pay:wallet:50");
  await cb(53, "pay:wallet:50");
  expect(await rows(e, "SELECT id FROM orders")).toHaveLength(1);
  expect(calls.filter((x) => x.path === "/clients/add")).toHaveLength(1);
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 400,
  });
});
it("reserves one discount use atomically and rolls back the losing order", async () => {
  const { e } = await store(false);
  await run(
    e,
    "INSERT INTO discount_codes(code,percent,max_uses) VALUES('SALE',50,1)",
  );
  const orders = await Promise.allSettled(
    ["k1", "k2"].map((key) =>
      checkout(e, 1, { method: "wallet", key, plan: 1, discount: "sale" }),
    ),
  );
  expect(orders.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(await required(e, "SELECT balance FROM users")).toEqual({
    balance: 450,
  });
});
it("combines two subscription payloads and removes duplicate URIs", async () => {
  const { e } = await store();
  await run(e, "DELETE FROM plan_targets WHERE panel_id=1");
  await run(
    e,
    "INSERT INTO panels(id,kind,name,base_url,sub_base_url,token) SELECT 3,kind,'Second','https://vpn.example/x2',sub_base_url,token FROM panels WHERE id=2",
  );
  const { seal } = await import("../src/core");
  await run(
    e,
    "UPDATE panels SET token=? WHERE id=3",
    await seal(e, "key", "panel:https://vpn.example/x2"),
  );
  await run(
    e,
    "INSERT INTO plan_targets(plan_id,panel_id,inbound_ids) VALUES(1,3,'[3]')",
  );
  const o = await checkout(e, 1, { plan: 1, key: "combo", method: "wallet" });
  const sub = await service(e, o.id);
  const response = await app.fetch(
    new Request(e.PUBLIC_URL + "/s/" + sub.sub_token),
    e,
  );
  expect(atob(await response.text())).toBe("vless://test@example.org:443#node");
  expect(response.headers.get("subscription-userinfo")).toBe(
    "upload=8; download=12; total=40; expire=2000000000",
  );
});
it("streams the DNS archive as a multipart Telegram document", async () => {
  const { e, api } = await store();
  let body = "";
  api.mockResolvedValueOnce(
    new Response("binary", { headers: { "content-type": "application/zstd" } }),
  );
  api.mockImplementationOnce(async (url, options) => {
    expect(url.endsWith("sendDocument")).toBe(true);
    body = await new Response(options?.body).text();
    return Response.json({ ok: true });
  });
  await sendBackup(e, 1);
  expect(body).toContain('filename="dns-1.tar.zst"');
  expect(body).toContain("binary");
});
