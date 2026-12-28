import worker from "./index";
import type { Env } from "./core";
import { bootstrap } from "./bootstrap";
import m1 from "../migrations/0001_init.sql";
import m2 from "../migrations/0002_public_dns_and_shared_quota.sql";
import m3 from "../migrations/0003_order_archive.sql";
import m4 from "../migrations/0004_portal_access.sql";
import m5 from "../migrations/0005_portal_pairings.sql";
import m6 from "../migrations/0006_portal_pairing_subscription_index.sql";
import m7 from "../migrations/0007_dns_edge_verified.sql";
import m8 from "../migrations/0008_plan_soft_delete.sql";
import m9 from "../migrations/0009_user_limits.sql";

const ready = new WeakSet<D1Database>();
async function initialize(e: Env) {
  if (ready.has(e.DB)) return;
  await bootstrap(e, [
    ["0001_init.sql", m1],
    ["0002_public_dns_and_shared_quota.sql", m2],
    ["0003_order_archive.sql", m3],
    ["0004_portal_access.sql", m4],
    ["0005_portal_pairings.sql", m5],
    ["0006_portal_pairing_subscription_index.sql", m6],
    ["0007_dns_edge_verified.sql", m7],
    ["0008_plan_soft_delete.sql", m8],
    ["0009_user_limits.sql", m9],
  ]);
  ready.add(e.DB);
}
export default {
  async fetch(req: Request, e: Env, ctx: ExecutionContext) {
    await initialize(e);
    return worker.fetch(req, e, ctx);
  },
  async scheduled(ctrl: ScheduledController, e: Env, ctx: ExecutionContext) {
    await initialize(e);
    return worker.scheduled(ctrl, e, ctx);
  },
};
