/**
 * Verifies the KST calendar math: day boundaries, view ranges, navigation, and
 * the datetime-local round trip that would otherwise be silently 9 hours off.
 *
 * Run: npx tsx web/test/time.manual.ts
 */
import {
  dayStartUtc, formatDuration, formatElapsed, fromLocalInputValue, kstDayKey,
  minutesIntoDay, monthDays, rangeFor, rangeLabel, shift, toLocalInputValue,
  weekDays, weekStart, weekdayOf,
} from '../src/time';

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(ok ? `PASS  ${name}` : `FAIL  ${name}`, ok ? '' : JSON.stringify(detail));
  if (!ok) failed++;
};

// The real recording: 05:02:24Z is 14:02 KST on Sep 4.
const REC = '2026-09-04T05:02:24.000Z';
check('recording lands on its KST day', kstDayKey(REC) === '2026-09-04', kstDayKey(REC));
check('minutes into day = 14*60+2', Math.round(minutesIntoDay(REC)) === 842, minutesIntoDay(REC));

// The midnight boundary: 15:00Z is next-day 00:00 KST.
check('15:00Z rolls to the next KST day', kstDayKey('2026-09-03T15:00:00Z') === '2026-09-04');
check('14:59Z stays on the same KST day', kstDayKey('2026-09-03T14:59:00Z') === '2026-09-03');
check('KST midnight is 15:00Z prior', new Date(dayStartUtc('2026-09-04')).toISOString() === '2026-09-03T15:00:00.000Z');
check('minutes at KST midnight = 0', minutesIntoDay('2026-09-03T15:00:00Z') === 0);

// Sep 1 2026 is a Tuesday.
check('weekdayOf Sep 1 2026 = Tue(2)', weekdayOf('2026-09-01') === 2, weekdayOf('2026-09-01'));
check('week containing Sep 4 starts Aug 30', weekStart('2026-09-04') === '2026-08-30', weekStart('2026-09-04'));
const wd = weekDays('2026-09-04');
check('week has 7 days Sun..Sat', wd.length === 7 && wd[0]!.weekday === 0 && wd[6]!.weekday === 6,
  wd.map(d => `${d.key}/${d.weekday}`));
check('week days are consecutive', wd.every((d, i) => i === 0 || dayStartUtc(d.key) - dayStartUtc(wd[i-1]!.key) === 86400000));

// Month grid.
const md = monthDays(2026, 9);
check('month grid is 42 cells', md.length === 42);
check('September has 30 in-range days', md.filter(d => d.inRange).length === 30, md.filter(d=>d.inRange).length);
check('grid starts Aug 30 (Sunday)', md[0]!.key === '2026-08-30' && md[0]!.weekday === 0, md[0]);
check('Feb 2028 has 29 days', monthDays(2028, 2).filter(d => d.inRange).length === 29);
check('Dec 2026 has 31 days', monthDays(2026, 12).filter(d => d.inRange).length === 31);

// View ranges must cover exactly the displayed span.
const dayR = rangeFor('day', '2026-09-04');
check('day range is 24h from KST midnight',
  dayR.fromUtc === '2026-09-03T15:00:00.000Z' && dayR.toUtc === '2026-09-04T15:00:00.000Z', dayR);
check('day range contains the recording', REC >= dayR.fromUtc && REC < dayR.toUtc);
const weekR = rangeFor('week', '2026-09-04');
check('week range spans 7 days',
  (Date.parse(weekR.toUtc) - Date.parse(weekR.fromUtc)) === 7 * 86400000, weekR);
check('week range contains the recording', REC >= weekR.fromUtc && REC < weekR.toUtc);
const monthR = rangeFor('month', '2026-09-04');
check('month range spans 42 days',
  (Date.parse(monthR.toUtc) - Date.parse(monthR.fromUtc)) === 42 * 86400000, monthR);
check('month range contains the recording', REC >= monthR.fromUtc && REC < monthR.toUtc);

// Navigation.
check('day +1', shift('day', '2026-09-04', 1) === '2026-09-05');
check('day -1 across month', shift('day', '2026-09-01', -1) === '2026-08-31');
check('week +1', shift('week', '2026-09-04', 1) === '2026-09-11');
check('month +1', shift('month', '2026-09-04', 1) === '2026-10-04');
check('month +1 clamps Jan 31 -> Feb 28', shift('month', '2026-01-31', 1) === '2026-02-28', shift('month','2026-01-31',1));
check('month +1 clamps into leap Feb', shift('month', '2028-01-31', 1) === '2028-02-29', shift('month','2028-01-31',1));
check('month -1 wraps the year', shift('month', '2026-01-15', -1) === '2025-12-15');
check('month +12 wraps forward', shift('month', '2026-09-04', 12) === '2027-09-04');

// datetime-local round trip — the classic 9-hour bug.
check('toLocalInputValue shows KST wall time', toLocalInputValue(REC) === '2026-09-04T14:02', toLocalInputValue(REC));
check('round trip preserves the instant',
  fromLocalInputValue(toLocalInputValue(REC)) === '2026-09-04T05:02:00.000Z',
  fromLocalInputValue(toLocalInputValue(REC)));
check('fromLocalInputValue treats input as KST',
  fromLocalInputValue('2026-09-04T14:02') === '2026-09-04T05:02:00.000Z');
check('accepts seconds', fromLocalInputValue('2026-09-04T14:02:30') === '2026-09-04T05:02:30.000Z');
check('rejects junk', fromLocalInputValue('nonsense') === undefined);
check('rejects empty', fromLocalInputValue('') === undefined);

// Labels and formatting.
check('month label', rangeLabel('month', '2026-09-04') === '2026년 9월', rangeLabel('month','2026-09-04'));
check('day label has weekday', rangeLabel('day', '2026-09-04').includes('9월 4일'), rangeLabel('day','2026-09-04'));
check('week label spans months', rangeLabel('week', '2026-09-04').includes('8월 30일'), rangeLabel('week','2026-09-04'));
check('duration 3523s = 59분', formatDuration(3523) === '59분', formatDuration(3523));
check('duration 3600s = 1시간', formatDuration(3600) === '1시간', formatDuration(3600));
check('duration 5400s = 1시간 30분', formatDuration(5400) === '1시간 30분', formatDuration(5400));
check('elapsed 65s = 1:05', formatElapsed(65) === '1:05', formatElapsed(65));
check('elapsed 3661s = 1:01:01', formatElapsed(3661) === '1:01:01', formatElapsed(3661));

console.log(failed === 0 ? '\nAll time checks passed.' : `\n${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
