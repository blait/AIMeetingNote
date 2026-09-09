/**
 * Exercises the matcher against the real recording's interval plus the edge
 * cases that would otherwise only show up in production: all-day events that
 * swallow everything, ties, and encoders that stamp the end time.
 *
 * Run: npx tsx api/test/match.manual.ts
 */
import { decideMatch, recordingInterval, scoreCandidates } from '../src/lib/match';
import type { CalendarEventLike } from '../src/lib/match';

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    console.log(`PASS  ${name}`);
  } else {
    failures++;
    console.log(`FAIL  ${name}`, detail ?? '');
  }
}

// The real recording, from the verified mvhd parse.
const REAL = { mvhdUtc: '2026-09-04T05:02:24.000Z', durationSec: 3523.008 };
const rec = recordingInterval({ ...REAL, uploadedAtMs: Date.parse('2026-09-08T10:33:00Z') });

check('uses mvhd, not upload time', rec.source === 'mvhd', rec);
check(
  'interval is 14:02-15:01 KST',
  new Date(rec.startMs).toISOString() === '2026-09-04T05:02:24.000Z' &&
    new Date(rec.endMs).toISOString() === '2026-09-04T06:01:07.008Z',
  rec,
);

// A 14:00-15:00 KST meeting = 05:00-06:00 UTC.
const iemMeeting: CalendarEventLike = {
  eventId: 'iem',
  summary: 'AWS IEM 사전 검토',
  startUtc: '2026-09-04T05:00:00.000Z',
  endUtc: '2026-09-04T06:00:00.000Z',
};

const m = decideMatch(rec, [iemMeeting]);
check('matches the overlapping meeting', m.status === 'MATCHED' && m.calendarEventId === 'iem', m);
check('score is high for a near-exact overlap', (m.score ?? 0) > 95, m.score);

// An all-day event covers the whole day and would always win on overlap.
const allDay: CalendarEventLike = {
  eventId: 'allday',
  summary: 'Company Holiday',
  isAllDay: true,
  startUtc: '2026-09-03T15:00:00.000Z',
  endUtc: '2026-09-04T15:00:00.000Z',
};
const withAllDay = decideMatch(rec, [allDay, iemMeeting]);
check(
  'all-day event does not hijack the match',
  withAllDay.status === 'MATCHED' && withAllDay.calendarEventId === 'iem',
  withAllDay,
);
check('all-day event is not even a candidate', scoreCandidates([allDay], rec).length === 0);

// Cancelled events must not match.
const cancelled: CalendarEventLike = { ...iemMeeting, eventId: 'cx', googleStatus: 'cancelled' };
check('cancelled event is skipped', scoreCandidates([cancelled], rec).length === 0);

// Two near-identical meetings should be reported as a tie, not guessed at.
const twin: CalendarEventLike = { ...iemMeeting, eventId: 'twin', summary: 'Duplicate invite' };
const ambiguous = decideMatch(rec, [iemMeeting, twin]);
check('near-identical events are AMBIGUOUS', ambiguous.status === 'AMBIGUOUS', ambiguous);
check('ambiguous result offers the options', ambiguous.candidates.length === 2, ambiguous.candidates);

// Nothing on the calendar that day.
const far: CalendarEventLike = {
  eventId: 'far',
  startUtc: '2026-09-01T01:00:00.000Z',
  endUtc: '2026-09-01T02:00:00.000Z',
};
check('no overlap yields UNMATCHED', decideMatch(rec, [far]).status === 'UNMATCHED');

// An encoder that stamps mvhd at the END: the meeting sits one duration earlier.
const earlier: CalendarEventLike = {
  eventId: 'earlier',
  summary: 'Meeting that ended when the file was stamped',
  startUtc: '2026-09-04T04:05:00.000Z',
  endUtc: '2026-09-04T05:02:00.000Z',
};
const shifted = decideMatch(rec, [earlier]);
check(
  'falls back to reading mvhd as the end time',
  shifted.status === 'MATCHED' && shifted.note === 'mvhd-interpreted-as-end',
  shifted,
);

// A recording started 20 min into a meeting still belongs to it, even though
// overlap as a fraction of the (short) recording is what saves it.
const lateStart = recordingInterval({
  mvhdUtc: '2026-09-04T05:20:00.000Z',
  durationSec: 600,
  uploadedAtMs: Date.now(),
});
check(
  'a short late-started recording still matches',
  decideMatch(lateStart, [iemMeeting]).status === 'MATCHED',
);

// Malformed events must not crash or match.
const junk: CalendarEventLike[] = [
  { eventId: 'no-times' },
  { eventId: 'bad', startUtc: 'not-a-date', endUtc: 'also-bad' },
  { eventId: 'inverted', startUtc: '2026-09-04T06:00:00Z', endUtc: '2026-09-04T05:00:00Z' },
];
check('malformed events are ignored safely', scoreCandidates(junk, rec).length === 0);

// With no usable timestamp at all, fall back to upload time.
const noMeta = recordingInterval({ durationSec: 3523.008, uploadedAtMs: Date.parse('2026-09-04T06:05:00Z') });
check('falls back to upload time', noMeta.source === 'upload', noMeta);
check(
  'upload fallback still finds the meeting',
  decideMatch(noMeta, [iemMeeting]).status === 'MATCHED',
);

console.log(failures === 0 ? '\nAll matcher checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
