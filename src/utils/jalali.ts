const TEHRAN_OFFSET_MS = 210 * 60 * 1000;

export function gregorianToJalali(gy: number, gm: number, gd: number): [number, number, number] {
  const gdm = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  let jy = gy <= 1600 ? 0 : 979;
  gy -= gy <= 1600 ? 621 : 1600;
  const gy2 = gm > 2 ? gy + 1 : gy;
  let days =
    365 * gy +
    Math.floor((gy2 + 3) / 4) -
    Math.floor((gy2 + 99) / 100) +
    Math.floor((gy2 + 399) / 400) -
    80 +
    gd +
    gdm[gm - 1];
  jy += 33 * Math.floor(days / 12053);
  days %= 12053;
  jy += 4 * Math.floor(days / 1461);
  days %= 1461;
  if (days > 365) {
    jy += Math.floor((days - 1) / 365);
    days = (days - 1) % 365;
  }
  const jm =
    days < 186 ? 1 + Math.floor(days / 31) : 7 + Math.floor((days - 186) / 30);
  const jd = 1 + (days < 186 ? days % 31 : (days - 186) % 30);
  return [jy, jm, jd];
}

const pad2 = (n: number) => String(n).padStart(2, "0");

export function toJalali(ms: number, withTime = false): string {
  const d = new Date(ms + TEHRAN_OFFSET_MS);
  const [jy, jm, jd] = gregorianToJalali(
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
  );
  const date = `${jy}/${pad2(jm)}/${pad2(jd)}`;
  if (!withTime) return date;
  return `${date} · ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

export function toJalaliMonthDay(ms: number): string {
  const d = new Date(ms + TEHRAN_OFFSET_MS);
  const [, jm, jd] = gregorianToJalali(
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
  );
  return `${pad2(jm)}/${pad2(jd)}`;
}

export function tehranDayStart(ms: number): number {
  const shifted = ms + TEHRAN_OFFSET_MS;
  const day = Math.floor(shifted / 86400000) * 86400000;
  return day - TEHRAN_OFFSET_MS;
}

export function progressBar(used: number, total: number, width = 10): string {
  if (!total || total <= 0) return "";
  const ratio = Math.max(0, Math.min(1, used / total));
  const filled = Math.round(ratio * width);
  return "▰".repeat(filled) + "▱".repeat(width - filled);
}

export function formatCardNumber(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (!digits) return raw.trim();
  return digits.replace(/(.{4})/g, "$1 ").trim();
}
