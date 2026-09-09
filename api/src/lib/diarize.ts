/**
 * Turns Amazon Transcribe's word-level output into speaker-attributed paragraphs.
 *
 * The one non-obvious hazard: punctuation items have no `start_time`, so any
 * code that keys off timestamps will either drop them (mangling the text) or
 * crash. They are attached to the preceding word instead.
 */

export interface TranscribeItem {
  type: 'pronunciation' | 'punctuation';
  start_time?: string;
  end_time?: string;
  speaker_label?: string;
  alternatives: Array<{ content: string; confidence?: string }>;
}

export interface SpeakerSegment {
  start_time: string;
  end_time: string;
  speaker_label: string;
}

export interface TranscribeOutput {
  results: {
    transcripts: Array<{ transcript: string }>;
    items: TranscribeItem[];
    speaker_labels?: {
      speakers: number;
      segments: SpeakerSegment[];
    };
  };
}

export interface DialogueTurn {
  speaker: string;
  /** Offset from the start of the recording, in seconds. */
  startSec: number;
  text: string;
}

/** Formats seconds as `H:MM:SS` for readable transcripts. */
export function formatOffset(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/**
 * Finds the speaker for a given time by scanning diarization segments. Used only
 * when items lack an inline `speaker_label`.
 */
function speakerAt(segments: SpeakerSegment[], timeSec: number): string | undefined {
  for (const seg of segments) {
    const start = Number(seg.start_time);
    const end = Number(seg.end_time);
    if (timeSec >= start && timeSec <= end) return seg.speaker_label;
  }
  return undefined;
}

/** Groups consecutive same-speaker words into turns. */
export function toDialogue(output: TranscribeOutput): DialogueTurn[] {
  const items = output.results?.items ?? [];
  const segments = output.results?.speaker_labels?.segments ?? [];

  const turns: DialogueTurn[] = [];
  let current: DialogueTurn | undefined;

  for (const item of items) {
    const content = item.alternatives?.[0]?.content;
    if (!content) continue;

    if (item.type === 'punctuation') {
      // No timestamp of its own — belongs to the word just emitted.
      if (current) current.text += content;
      continue;
    }

    const startSec = Number(item.start_time ?? NaN);
    if (!Number.isFinite(startSec)) continue;

    const speaker =
      item.speaker_label ?? speakerAt(segments, startSec) ?? 'spk_unknown';

    if (!current || current.speaker !== speaker) {
      current = { speaker, startSec, text: content };
      turns.push(current);
    } else {
      current.text += ` ${content}`;
    }
  }

  return turns;
}

/**
 * Renders turns as plain text, optionally substituting real names for the
 * `spk_N` labels.
 */
export function renderDialogue(
  turns: DialogueTurn[],
  speakerMap: Record<string, string> = {},
): string {
  return turns
    .map((t) => `[${formatOffset(t.startSec)}] ${speakerMap[t.speaker] ?? t.speaker}: ${t.text}`)
    .join('\n\n');
}

/** Distinct speaker labels, for seeding the rename UI. */
export function speakerLabels(turns: DialogueTurn[]): string[] {
  return [...new Set(turns.map((t) => t.speaker))].sort();
}
