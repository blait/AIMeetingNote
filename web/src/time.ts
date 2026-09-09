/**
 * Time helpers, all anchored on Asia/Seoul.
 *
 * Seoul has no DST — a fixed +09:00 all year — so ranges can be built from
 * literal offset strings without a date library, and stepping by 24h never
 * skips or repeats an hour. All arithmetic stays in epoch milliseconds; the
 * timezone appears only when formatting.
 */

export const KST_OFFSET = '+09:00';
const TZ = 'Asia/Seoul';
export const DAY_MS = 24 * 60 * 60 * 1000;

export type ViewMode = 'day' | 'week' | 'month';

const pad = (n: number) => String(n).padStart(2, '0');

/** `YYYY-MM-DD` for an instant, as seen in Seoul. */
export function kstDayKey(instant: string | number): string {
  const ms = typeof instant === 'number' ? instant : Date.parse(instant);
  // 'en-CA' yields ISO-shaped dates, avoiding manual assembly.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

/** The UTC instant of midnight in Seoul on a `YYYY-MM-DD` day. */
export function dayStartUtc(dayKey: string): number {
  return Date.parse(`${dayKey}T00:00:00${KST_OFFSET}`);
}

/** Minutes since Seoul midnight — the vertical position in a time grid. */
export function minutesIntoDay(utcIso: string): number {
  const ms = Date.parse(utcIso);
  return (ms - dayStartUtc(kstDayKey(ms))) / 60_000;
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

/**
 * Formats an instant for a `datetime-local` input, which expects Seoul wall
 * time with no offset — `toISOString().slice(0,16)` would silently be 9 hours
 * early.
 */
export function toLocalInputValue(utcIso: string): string {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(Date.parse(utcIso)));
  // 'sv-SE' gives "2026-09-04 14:02"; the input wants a 'T' separator.
  return parts.replace(' ', 'T');
}

/**
 * Reads a `datetime-local` value as Seoul wall time and returns a UTC instant.
 *
 * The value is `YYYY-MM-DDTHH:MM`, or `YYYY-MM-DDTHH:MM:SS` in some browsers.
 * Appending the offset is what makes this unambiguous — parsing the bare string
 * would use the viewer's own timezone.
 */
export function fromLocalInputValue(value: string): string | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(:\d{2})?$/.exec(value.trim());
  if (!match) return undefined;
  const ms = Date.parse(`${match[1]}T${match[2]}${match[3] ?? ':00'}${KST_OFFSET}`);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

export interface DayCell {
  /** `YYYY-MM-DD` in Seoul. */
  key: string;
  dayOfMonth: number;
  month: number;
  /** False for days borrowed from an adjacent month to fill the grid. */
  inRange: boolean;
  isToday: boolean;
  /** 0 = Sunday. */
  weekday: number;
}

function cellFor(ms: number, inRange: boolean, today: string): DayCell {
  const key = kstDayKey(ms);
  const [, m, d] = key.split('-');
  return {
    key,
    dayOfMonth: Number(d),
    month: Number(m),
    inRange,
    isToday: key === today,
    weekday: new Date(dayStartUtc(key) + 12 * 60 * 60 * 1000).getUTCDay(),
  };
}

/** Weekday index (0 = Sunday) of a Seoul day. */
export function weekdayOf(dayKey: string): number {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' }).format(
    new Date(dayStartUtc(dayKey) + 12 * 60 * 60 * 1000),
  );
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(name);
}

/** The Sunday that begins the week containing `dayKey`. */
export function weekStart(dayKey: string): string {
  return kstDayKey(dayStartUtc(dayKey) - weekdayOf(dayKey) * DAY_MS);
}

/** The seven days of the week containing `dayKey`. */
export function weekDays(dayKey: string): DayCell[] {
  const start = dayStartUtc(weekStart(dayKey));
  const today = kstToday();
  return Array.from({ length: 7 }, (_, i) => cellFor(start + i * DAY_MS, true, today));
}

/**
 * The 6x7 month grid, starting on Sunday. Six rows is always enough and keeps
 * the grid a fixed height, so switching months doesn't make the page jump.
 */
export function monthDays(year: number, month: number): DayCell[] {
  const first = `${year}-${pad(month)}-01`;
  const gridStart = dayStartUtc(first) - weekdayOf(first) * DAY_MS;
  const today = kstToday();
  return Array.from({ length: 42 }, (_, i) => {
    const cell = cellFor(gridStart + i * DAY_MS, true, today);
    return { ...cell, inRange: cell.month === month };
  });
}

/** The UTC range covering a view, for the API query. */
export function rangeFor(mode: ViewMode, anchorDay: string): { fromUtc: string; toUtc: string } {
  if (mode === 'day') {
    const start = dayStartUtc(anchorDay);
    return {
      fromUtc: new Date(start).toISOString(),
      toUtc: new Date(start + DAY_MS).toISOString(),
    };
  }
  if (mode === 'week') {
    const start = dayStartUtc(weekStart(anchorDay));
    return {
      fromUtc: new Date(start).toISOString(),
      toUtc: new Date(start + 7 * DAY_MS).toISOString(),
    };
  }
  // Month view shows adjacent-month days too, so the query spans the whole grid.
  const [y, m] = anchorDay.split('-').map(Number);
  const days = monthDays(y!, m!);
  return {
    fromUtc: new Date(dayStartUtc(days[0]!.key)).toISOString(),
    toUtc: new Date(dayStartUtc(days[41]!.key) + DAY_MS).toISOString(),
  };
}

/** Moves the anchor by one view-sized step. */
export function shift(mode: ViewMode, anchorDay: string, delta: number): string {
  if (mode === 'day') return kstDayKey(dayStartUtc(anchorDay) + delta * DAY_MS);
  if (mode === 'week') return kstDayKey(dayStartUtc(anchorDay) + delta * 7 * DAY_MS);

  const [y, m, d] = anchorDay.split('-').map(Number);
  let year = y!;
  let month = m! + delta;
  while (month < 1) {
    month += 12;
    year -= 1;
  }
  while (month > 12) {
    month -= 12;
    year += 1;
  }
  // Clamp the day so stepping from the 31st into a shorter month stays valid.
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${pad(month)}-${pad(Math.min(d!, lastDay))}`;
}

/** The heading above the calendar. */
export function rangeLabel(mode: ViewMode, anchorDay: string): string {
  const [y, m, d] = anchorDay.split('-').map(Number);
  if (mode === 'month') return `${y}년 ${m}월`;
  if (mode === 'day') {
    const weekday = new Intl.DateTimeFormat('ko-KR', { timeZone: TZ, weekday: 'short' }).format(
      new Date(dayStartUtc(anchorDay) + 12 * 60 * 60 * 1000),
    );
    return `${y}년 ${m}월 ${d}일 (${weekday})`;
  }
  const days = weekDays(anchorDay);
  const a = days[0]!;
  const b = days[6]!;
  return a.month === b.month
    ? `${y}년 ${a.month}월 ${a.dayOfMonth}일 – ${b.dayOfMonth}일`
    : `${y}년 ${a.month}월 ${a.dayOfMonth}일 – ${b.month}월 ${b.dayOfMonth}일`;
}

export function formatDuration(sec?: number): string {
  if (!sec) return '';
  const m = Math.round(sec / 60);
  if (m < 60) return `${m}분`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}시간 ${rem}분` : `${h}시간`;
}

/** `M:SS` / `H:MM:SS`, for the live recording timer. */
export function formatElapsed(sec: number): string {
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = s % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(rest)}` : `${m}:${pad(rest)}`;
}
