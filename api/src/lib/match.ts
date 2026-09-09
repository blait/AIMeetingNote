/**
 * Maps a recording onto a calendar event by temporal overlap.
 *
 * Timezone discipline, because this is where such code rots:
 *   1. Every stored instant is a UTC ISO-8601 string with a literal `Z`.
 *   2. All arithmetic is on epoch milliseconds. Never construct a Date from a
 *      naive string — JS parses date-only as UTC but date-time as local, and
 *      that inconsistency is exactly what produces silent 9-hour errors here.
 *   3. Conversion to Asia/Seoul happens only when rendering, never in logic.
 */

export const MIN_OVERLAP_RATIO = 0.5;
export const START_TOLERANCE_MIN = 30;
/** Below this score gap the top two candidates are treated as a tie. */
export const AMBIGUITY_MARGIN = 10;

export interface CalendarEventLike {
  eventId: string;
  summary?: string;
  /** UTC ISO-8601. Absent for all-day events, which carry only a date. */
  startUtc?: string;
  endUtc?: string;
  isAllDay?: boolean;
  googleStatus?: string;
  attendees?: string[];
}

export interface Interval {
  startMs: number;
  endMs: number;
}

export interface RecordingInterval extends Interval {
  /** Provenance of the timestamp, surfaced in the UI so a guess reads as a guess. */
  source: 'user' | 'mvhd' | 'upload';
}

export interface Candidate {
  eventId: string;
  summary?: string;
  /** Overlap as a fraction of the shorter of the two intervals. */
  ratio: number;
  /** Absolute gap between the two start times, in minutes. */
  startDeltaMin: number;
  score: number;
}

export type MatchStatus = 'MATCHED' | 'AMBIGUOUS' | 'UNMATCHED';

export interface MatchResult {
  status: MatchStatus;
  calendarEventId?: string;
  score?: number;
  candidates: Candidate[];
  /** Set when the mvhd timestamp had to be read as the recording's end. */
  note?: string;
}

/**
 * Decides the recording's wall-clock interval, preferring the most trustworthy
 * source available. File mtime is deliberately absent: it reflects when the file
 * was copied, which on the sample recording was 4 days after it was made.
 */
export function recordingInterval(args: {
  mvhdUtc?: string;
  durationSec: number;
  userHintUtc?: string;
  uploadedAtMs: number;
}): RecordingInterval {
  const durationMs = args.durationSec * 1000;

  if (args.userHintUtc) {
    const startMs = Date.parse(args.userHintUtc);
    if (Number.isFinite(startMs)) {
      return { startMs, endMs: startMs + durationMs, source: 'user' };
    }
  }
  if (args.mvhdUtc) {
    const startMs = Date.parse(args.mvhdUtc);
    if (Number.isFinite(startMs)) {
      return { startMs, endMs: startMs + durationMs, source: 'mvhd' };
    }
  }
  // Weakest fallback: assume the upload happened right after recording ended.
  return {
    startMs: args.uploadedAtMs - durationMs,
    endMs: args.uploadedAtMs,
    source: 'upload',
  };
}

/**
 * Ranks events against a recording interval.
 *
 * All-day events are excluded on purpose. They span the entire day, so they
 * overlap every recording made that day and would otherwise always win.
 */
export function scoreCandidates(events: CalendarEventLike[], rec: Interval): Candidate[] {
  const recLen = rec.endMs - rec.startMs;
  const out: Candidate[] = [];

  for (const e of events) {
    if (e.googleStatus === 'cancelled') continue;
    if (e.isAllDay || !e.startUtc || !e.endUtc) continue;

    const es = Date.parse(e.startUtc);
    const ee = Date.parse(e.endUtc);
    if (!Number.isFinite(es) || !Number.isFinite(ee) || ee <= es) continue;

    const overlapMs = Math.max(0, Math.min(rec.endMs, ee) - Math.max(rec.startMs, es));
    if (overlapMs === 0) continue;

    const shorter = Math.min(recLen, ee - es);
    if (shorter <= 0) continue;

    const ratio = overlapMs / shorter;
    const startDeltaMin = Math.abs(es - rec.startMs) / 60_000;

    // Either a solid overlap or a near-identical start qualifies: a recording
    // begun late still belongs to the meeting, and so does one cut short.
    if (ratio >= MIN_OVERLAP_RATIO || startDeltaMin <= START_TOLERANCE_MIN) {
      out.push({
        eventId: e.eventId,
        summary: e.summary,
        ratio,
        startDeltaMin,
        // Overlap dominates; start proximity breaks ties among similar overlaps.
        score: ratio * 100 - Math.min(startDeltaMin, 120) * 0.25,
      });
    }
  }

  return out.sort((a, b) => b.score - a.score);
}

export function decideMatch(rec: RecordingInterval, events: CalendarEventLike[]): MatchResult {
  let candidates = scoreCandidates(events, rec);
  let note: string | undefined;

  // Apple's Voice Memos writes mvhd creation_time at recording *start*, but
  // some encoders write it at the end. If nothing matched, try that reading
  // before giving up.
  if (candidates.length === 0 && rec.source === 'mvhd') {
    const durationMs = rec.endMs - rec.startMs;
    const shifted: Interval = { startMs: rec.startMs - durationMs, endMs: rec.startMs };
    const alt = scoreCandidates(events, shifted);
    if (alt.length > 0) {
      candidates = alt;
      note = 'mvhd-interpreted-as-end';
    }
  }

  if (candidates.length === 0) return { status: 'UNMATCHED', candidates: [] };

  const top = candidates[0]!;
  const runnerUp = candidates[1];
  if (runnerUp && top.score - runnerUp.score < AMBIGUITY_MARGIN) {
    // Too close to call. Surface the options rather than silently pick one.
    return { status: 'AMBIGUOUS', candidates: candidates.slice(0, 3), ...(note ? { note } : {}) };
  }

  return {
    status: 'MATCHED',
    calendarEventId: top.eventId,
    score: top.score,
    candidates: candidates.slice(0, 3),
    ...(note ? { note } : {}),
  };
}
