/**
 * Time helpers, all anchored on Asia/Seoul.
 *
 * Seoul has no DST — a fixed +09:00 all year — so the month grid can be built
 * from literal offset strings without a date library. All arithmetic stays in
 * epoch milliseconds; the timezone appears only when formatting.
 */

export const KST_OFFSET = '+09:00';
const TZ = 'Asia/Seoul';

/** `YYYY-MM-DD` for an instant, as seen in Seoul. */
export function kstDayKey(utcIso: string | number): string {
  const ms = typeof utcIso === 'number' ? utcIso : Date.parse(utcIso);
  // 'en-CA' yields ISO-shaped dates, avoiding manual padding.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

export function kstTime(utcIso: string): string {
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: TZ,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(Date.parse(utcIso)));
}

export function kstDateTime(utcIso: string): string {
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: TZ,
    dateStyle: 'medium',
    timeStyle: 'short',
    hour12: false,
  }).format(new Date(Date.parse(utcIso)));
}

/** Today's `YYYY-MM-DD` in Seoul. */
export function kstToday(): string {
  return kstDayKey(Date.now());
}

/** `{ year, month }` (month is 1-based) for the current Seoul date. */
export function kstCurrentMonth(): { year: number; month: number } {
  const [y, m] = kstToday().split('-');
  return { year: Number(y), month: Number(m) };
}

/**
 * The UTC instants bounding a Seoul calendar month. Because the offset is
 * fixed, the boundary is exact with no DST edge case.
 */
export function monthRangeUtc(year: number, month: number): { fromUtc: string; toUtc: string } {
  const pad = (n: number) => String(n).padStart(2, '0');
  const start = new Date(`${year}-${pad(month)}-01T00:00:00${KST_OFFSET}`);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const end = new Date(`${nextYear}-${pad(nextMonth)}-01T00:00:00${KST_OFFSET}`);
  return { fromUtc: start.toISOString(), toUtc: end.toISOString() };
}

export interface GridDay {
  /** `YYYY-MM-DD` in Seoul. */
  key: string;
  dayOfMonth: number;
  /** False for the leading/trailing days borrowed from adjacent months. */
  inMonth: boolean;
  isToday: boolean;
  isWeekend: boolean;
}

/**
 * Builds the 6x7 month grid, starting on Sunday.
 *
 * Day arithmetic is done by stepping UTC midnight of the Seoul day, which is
 * safe precisely because the offset never changes.
 */
export function buildMonthGrid(year: number, month: number): GridDay[] {
  const pad = (n: number) => String(n).padStart(2, '0');
  const firstKst = new Date(`${year}-${pad(month)}-01T00:00:00${KST_OFFSET}`);

  // Weekday of the 1st as seen in Seoul.
  const weekdayName = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' }).format(
    firstKst,
  );
  const weekdayIndex = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekdayName);

  const dayMs = 24 * 60 * 60 * 1000;
  const gridStartMs = firstKst.getTime() - weekdayIndex * dayMs;
  const today = kstToday();

  const days: GridDay[] = [];
  for (let i = 0; i < 42; i++) {
    const ms = gridStartMs + i * dayMs;
    const key = kstDayKey(ms);
    const [, m, d] = key.split('-');
    const dow = i % 7;
    days.push({
      key,
      dayOfMonth: Number(d),
      inMonth: Number(m) === month,
      isToday: key === today,
      isWeekend: dow === 0 || dow === 6,
    });
  }
  return days;
}

export function formatDuration(sec?: number): string {
  if (!sec) return '';
  const m = Math.round(sec / 60);
  if (m < 60) return `${m}분`;
  return `${Math.floor(m / 60)}시간 ${m % 60}분`;
}
