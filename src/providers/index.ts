import { cache, check, open, required, type Env, type Panel } from "../core";
import { Dn3UI } from "./dn3ui";
import { ThreeXUI } from "./threexui";
export async function provider(e: Env, id: number, includeDisabled = false) {
  const p = await required<Panel>(e, "SELECT * FROM panels WHERE id=?", id);
  check(p.enabled || includeDisabled, "disabled");
  const token = await open(e, p.token, "panel:" + p.base_url);
  return p.kind === "3x-ui"
    ? new ThreeXUI(p.base_url, token, p.sub_base_url)
    : new Dn3UI(p.base_url, token, JSON.parse(p.dns_endpoints));
}
export function dnsMeta(e: Env, id: number, p: Dn3UI) {
  return cache(
    e,
    "dns:" + id,
    async () => {
      const [s, g] = await Promise.all([p.getSettings(), p.listGroups()]);
      return {
        settings: s,
        groups: g
          .filter((x) => x.enabled)
          .map(({ id, name }) => ({ id, name })),
      };
    },
    180,
  );
}
export async function options(e: Env, id: number, fresh = false) {
  const load = async () => {
    const p = await provider(e, id, true);
    if (p.kind === "3x-ui")
      return (await p.listInbounds())
        .filter((x) => x.enable !== false)
        .map((x) => ({ id: x.id, name: x.remark || x.protocol + " " + x.id }));
    await p.testConnection();
    return (await p.listGroups())
      .filter((x) => x.enabled)
      .map(({ id, name }) => ({ id, name }));
  };
  return fresh ? load() : cache(e, "options:" + id, load);
}
