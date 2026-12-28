import {
  check,
  hex,
  hmac,
  one,
  Problem,
  random,
  rate,
  required,
  run,
  type Env,
  type Subscription,
} from "../core";
import { ipAddress } from "../providers/dn3ui";
import { btn, escHtml, send } from "../telegram/api";

const approvalMs = 5 * 60_000;
// A short lease limits replay of the same HWID from another network during
// subscription downloads. Live tunnel IP enforcement belongs to 3x-ui.
export const leaseMs = 90_000;
type Owner = Pick<Subscription, "id" | "telegram_id" | "user_limit"> & {
  lang: string;
};

export async function networkHash(e: Env, id: string, address: string) {
  check(address && address !== "unknown", "clientIpRequired", 403);
  return hex(
    await hmac(e.ENCRYPTION_KEY, `device:${id}:ip:${ipAddress(address)}`),
  );
}

export function maskedIp(value: string) {
  try {
    const ip = ipAddress(value);
    return ip.includes(":")
      ? ip.split(":").slice(0, 3).join(":") + ":…"
      : ip.replace(/\d+$/, "×");
  } catch {
    return "—";
  }
}

export function accessWarning(
  fa: boolean,
  count: number,
  limit: number,
  vpn: boolean,
) {
  const subject = vpn ? "VPN" : fa ? "پنل اشتراک" : "portal";
  const n = count + 1;
  if (!fa)
    return `${count ? "⚠️ " : ""}New ${subject} access · user ${n} of ${limit}\n${count} already approved. ${n === limit ? "This fills the last slot." : ""}${vpn ? "" : " Existing sessions stay signed in."}`;
  const person =
    n === 1
      ? "اول"
      : n === 2
        ? "دوم"
        : n === 3
          ? "سوم"
          : "شمارهٔ " + n.toLocaleString("fa");
  return `${count ? "⚠️ " : ""}نفر ${person} می‌خواهد به ${subject} اضافه شود.\n${count.toLocaleString("fa")} از ${limit.toLocaleString("fa")} جایگاه پر است.${n === limit ? " با تأیید شما ظرفیت تکمیل می‌شود." : ""}${!vpn && count ? " دسترسی قبلی‌ها برقرار می‌ماند." : ""}`;
}

export async function fullWarning(e: Env, sub: Owner, vpn: boolean) {
  const fa = sub.lang === "fa";
  const label = vpn ? "VPN" : fa ? "پنل" : "portal";
  // A shared URL must not allow repeated notifications to the owner.
  try {
    await rate(e, `full:${sub.id}:${Number(vpn)}`, 1, 900);
    await send(
      e,
      sub.telegram_id,
      fa
        ? `⛔ درخواست جدید ${label} برای اشتراک ${sub.id} رد شد. ظرفیت ${sub.user_limit.toLocaleString("fa")} نفره پر است. اگر این درخواست را نمی‌شناسید، دسترسی‌ها را بررسی کنید.`
        : `⛔ New ${label} access blocked for ${sub.id}. All ${sub.user_limit} slots are full. Review access if this was unexpected.`,
      [[btn(fa ? "بررسی اشتراک" : "Review subscription", "service:" + sub.id)]],
      undefined,
      { protect_content: true },
    );
  } catch {
    // Notification failure never permits access.
  }
}

export async function authorizeDevice(
  e: Env,
  sub: Owner & { sub_token: string },
  hwid: string | undefined,
  address: string,
  model: string,
) {
  check(
    hwid &&
      /^[\x21-\x7e]{6,256}$/.test(hwid) &&
      !hwid.includes(",") &&
      !/^(?:unknown|undefined|0+|null|00000000-0000-0000-0000-000000000000)$/i.test(
        hwid,
      ),
    "hwidRequired",
    403,
  );
  const network = await networkHash(e, sub.id, address);
  const device = hex(
    await hmac(e.ENCRYPTION_KEY, `device:${sub.id}:hwid:${hwid}`),
  );
  const now = Date.now();
  // Compare and extend the lease in one write, even on different Workers.
  if (
    await run(
      e,
      `UPDATE subscription_devices SET ip_hash=?,ip_until=?
      WHERE subscription_id=? AND hwid_hash=? AND approved_at IS NOT NULL
      AND (ip_hash=? OR ip_until<=?)`,
      network,
      now + leaseMs,
      sub.id,
      device,
      network,
      now,
    )
  )
    return;
  const current = await one<{
    approved_at: number | null;
    expires_at: number;
    ip_until: number;
  }>(
    e,
    "SELECT approved_at,expires_at,ip_until FROM subscription_devices WHERE subscription_id=? AND hwid_hash=?",
    sub.id,
    device,
  );
  if (current?.approved_at != null)
    throw new Problem(
      "deviceIpBusy",
      429,
      Math.max(1, Math.ceil((current.ip_until - now) / 1000)),
    );
  if (current && current.expires_at > now)
    throw new Problem("devicePending", 403);
  const { used } = await required<{ used: number }>(
    e,
    "SELECT count(*) AS used FROM subscription_devices WHERE subscription_id=? AND approved_at IS NOT NULL",
    sub.id,
  );
  if (used >= sub.user_limit) {
    await fullWarning(e, sub, true);
    throw new Problem("deviceLimit", 403);
  }
  await rate(
    e,
    "device:start:" + sub.id,
    Math.max(6, sub.user_limit * 2),
    1800,
  );
  const challenge = random(18);
  // One pending request at a time gives the owner an unambiguous ordinal.
  const created = await run(
    e,
    `INSERT INTO subscription_devices
      (subscription_id,hwid_hash,challenge,expires_at,ip_hash,ip_until)
    SELECT id,?,?,?,?,0 FROM subscriptions s WHERE id=? AND sub_token=? AND status='active'
      AND (SELECT count(*) FROM subscription_devices WHERE subscription_id=s.id AND approved_at IS NOT NULL)=?
      AND NOT EXISTS(SELECT 1 FROM subscription_devices WHERE subscription_id=s.id AND approved_at IS NULL AND expires_at>?)
    ON CONFLICT(subscription_id,hwid_hash) DO UPDATE SET
      challenge=excluded.challenge,expires_at=excluded.expires_at,ip_hash=excluded.ip_hash
    WHERE approved_at IS NULL AND expires_at<=?`,
    device,
    challenge,
    now + approvalMs,
    network,
    sub.id,
    sub.sub_token,
    used,
    now,
    now,
  );
  check(created, "devicePending", 403);
  const fa = sub.lang === "fa";
  const description = escHtml(
    model
      .replace(/[^\x20-\x7e]/g, "")
      .trim()
      .slice(0, 64) || "—",
  );
  try {
    await send(
      e,
      sub.telegram_id,
      [
        accessWarning(fa, used, sub.user_limit, true),
        `${fa ? "اشتراک" : "Subscription"} <code>${escHtml(sub.id)}</code>`,
        `📱 <code>${description}</code> · IP <code>${maskedIp(address)}</code>`,
        fa
          ? "فقط اگر این دستگاه را می‌شناسید و همین حالا درخواست داده‌اید، ظرف ۵ دقیقه تأیید کنید. سپس ساب را در برنامه دوباره وارد یا به‌روزرسانی کنید."
          : "Approve within 5 minutes only if you recognize this device. Then refresh the subscription in the app.",
      ].join("\n"),
      [
        [
          btn(
            fa ? "تأیید دستگاه" : "Approve device",
            "deviceOK:" + challenge,
            "success",
          ),
          btn(fa ? "رد درخواست" : "Decline", "deviceNo:" + challenge, "danger"),
        ],
      ],
      undefined,
      { parse_mode: "HTML", protect_content: true },
    );
  } catch {
    await run(
      e,
      "DELETE FROM subscription_devices WHERE challenge=? AND approved_at IS NULL",
      challenge,
    );
    throw new Problem("upstream", 503);
  }
  throw new Problem("devicePending", 403);
}

export async function decideDevice(
  e: Env,
  challenge: string,
  uid: number,
  accept: boolean,
) {
  if (!/^[\w-]{24}$/.test(challenge)) return false;
  const now = Date.now();
  const action = accept
    ? "UPDATE subscription_devices SET approved_at=?,ip_until=?"
    : "DELETE FROM subscription_devices";
  return (
    (await run(
      e,
      `${action} WHERE challenge=? AND approved_at IS NULL AND expires_at>?
    AND EXISTS(SELECT 1 FROM subscriptions s JOIN users u ON u.telegram_id=s.telegram_id
      WHERE s.id=subscription_devices.subscription_id AND s.telegram_id=? AND u.banned=0 AND s.status='active'
      AND s.user_limit>(SELECT count(*) FROM subscription_devices d WHERE d.subscription_id=s.id AND d.approved_at IS NOT NULL))`,
      ...(accept ? [now, now + leaseMs] : []),
      challenge,
      now,
      uid,
    )) === 1
  );
}
