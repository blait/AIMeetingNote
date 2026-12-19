/**
 * Cohere's words, Transcribe's speakers.
 *
 * The GPU engine is Cohere Transcribe 2.0, the most accurate of the engines measured
 * on our own recordings (README 「측정 결과」), but it does no speaker diarization.
 * Transcribe, which runs on every meeting anyway, does. So each Cohere word gets the
 * speaker Transcribe heard at that moment: the segment holding the word's midpoint,
 * or the nearest one when the word falls in a gap between segments.
 *
 * The result is only a first draft of who said what — at a speaker change the two
 * engines' clocks disagree by a word or two, and a quick "네" between two sentences
 * of someone else lands on whichever side its midpoint does. The reconcile prompt
 * asks the model to review speakers in context, and that pass is the one the reader
 * sees.
 */
import type { DialogueTurn, TranscribeOutput } from './diarize';

export interface TimedWord {
  text: string;
  startSec: number;
  endSec: number;
}

/** What gpu/cohere_run.py uploads. */
export interface WordsDoc {
  engine: string;
  words: TimedWord[];
  /** Words the aligner could not time; they are not in `words`. */
  unaligned?: number;
  /** Repeats cut by the loop guard. */
  collapsed?: number;
}

export interface SpeakerSpan {
  speaker: string;
  startSec: number;
  endSec: number;
}

/**
 * Transcribe's speaker spans, from its diarization segments — or, when a job has
 * none, from its words, which carry their own labels.
 */
export function transcribeSpans(raw: TranscribeOutput | undefined): SpeakerSpan[] {
  const segments = raw?.results?.speaker_labels?.segments ?? [];
  const spans: SpeakerSpan[] = segments.length
    ? segments.map((s) => ({ speaker: s.speaker_label, startSec: Number(s.start_time), endSec: Number(s.end_time) }))
    : (raw?.results?.items ?? [])
        .filter((i) => i.type === 'pronunciation' && i.speaker_label && i.start_time && i.end_time)
        .map((i) => ({ speaker: i.speaker_label!, startSec: Number(i.start_time), endSec: Number(i.end_time) }));
  return spans
    .filter((s) => Number.isFinite(s.startSec) && Number.isFinite(s.endSec))
    .sort((a, b) => a.startSec - b.startSec);
}

/**
 * Speaker spans from Transcribe's turns, when its raw output is gone (raw output
 * expires; turns do not): each turn runs until the next one starts.
 */
export function spansFromTurns(turns: DialogueTurn[]): SpeakerSpan[] {
  return turns.map((t, i) => ({ speaker: t.speaker, startSec: t.startSec, endSec: turns[i + 1]?.startSec ?? Infinity }));
}

/** The speaker at `t`: the span holding it, else the nearest span. */
export function speakerAt(spans: SpeakerSpan[], t: number): string | undefined {
  if (!spans.length) return undefined;
  // Last span starting at or before t.
  let lo = 0;
  let hi = spans.length - 1;
  let at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]!.startSec <= t) {
      at = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  // Spans may overlap (Transcribe marks crosstalk that way): the latest one still
  // running at t wins, which is the one that started most recently.
  for (let i = at; i >= 0 && i >= at - 8; i--) {
    if (spans[i]!.endSec >= t) return spans[i]!.speaker;
  }
  const before = at >= 0 ? spans[at]! : undefined;
  const after = spans[at + 1];
  if (!before) return after!.speaker;
  if (!after) return before.speaker;
  return t - before.endSec <= after.startSec - t ? before.speaker : after.speaker;
}

/** Pause after which the same speaker starts a new turn. */
const PAUSE_SEC = 2.5;
/**
 * A turn this long ends at its next sentence end, and one twice as long ends anyway.
 *
 * Every turn carries one time, its start, and the reviewing model has no finer clock
 * than that: when it splits a turn it can only give the pieces the turn's start. One
 * person talking for five minutes became a single turn, so what was said at 9:00 was
 * stamped 5:02. And the reference transcript is cut into windows by turn start, so a
 * five-minute reference turn carried the next window's speech into this one, where it
 * read as speech only the reference had heard and went in twice. Turns of at most a
 * minute, on both sides, keep a time every half minute and the windows aligned.
 */
const TURN_SEC = 30;

interface SpokenWord extends TimedWord {
  speaker: string;
}

/** Consecutive words of one speaker as turns, cut at pauses and after about half a minute. */
function groupTurns(words: SpokenWord[]): DialogueTurn[] {
  const turns: DialogueTurn[] = [];
  let lastEnd = -Infinity;
  let lastText = '';
  for (const w of words) {
    const last = turns[turns.length - 1];
    const length = last ? w.endSec - last.startSec : 0;
    const sentenceEnded = /[.?!]$/.test(lastText);
    const keepGoing = last && last.speaker === w.speaker && w.startSec - lastEnd <= PAUSE_SEC
      && !(length > TURN_SEC && sentenceEnded) && length <= 2 * TURN_SEC;
    if (keepGoing) {
      last.text += ` ${w.text}`;
    } else {
      turns.push({ speaker: w.speaker, startSec: w.startSec, text: w.text });
    }
    lastEnd = w.endSec;
    lastText = w.text;
  }
  return turns;
}

/** Words grouped into turns, each with the speaker Transcribe heard. */
export function mergeWords(words: TimedWord[], spans: SpeakerSpan[]): DialogueTurn[] {
  return groupTurns(words.map((w) => ({ ...w, speaker: speakerAt(spans, (w.startSec + w.endSec) / 2) ?? 'spk_0' })));
}

/**
 * Transcribe's own words as turns cut the same way — the reference the reviewing
 * model compares against, at the same grain as the Cohere turns. Punctuation has no
 * time of its own and stays with the word before it.
 */
export function transcribeTurns(raw: TranscribeOutput): DialogueTurn[] {
  const spans = transcribeSpans(raw);
  const words: SpokenWord[] = [];
  for (const item of raw.results?.items ?? []) {
    const content = item.alternatives?.[0]?.content;
    if (!content) continue;
    if (item.type === 'punctuation') {
      const prev = words[words.length - 1];
      if (prev) prev.text += content;
      continue;
    }
    const startSec = Number(item.start_time);
    const endSec = Number(item.end_time);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) continue;
    words.push({ text: content, startSec, endSec, speaker: item.speaker_label ?? speakerAt(spans, startSec) ?? 'spk_0' });
  }
  return groupTurns(words);
}
