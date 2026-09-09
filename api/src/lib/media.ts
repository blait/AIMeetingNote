/**
 * Maps uploads onto the media formats Amazon Transcribe accepts.
 *
 * This matters more than it looks. Browser recordings arrive as `webm` (Chrome,
 * Firefox) or `mp4` (Safari), never `m4a`, so a hardcoded format would make
 * every in-browser recording fail at the Transcribe call rather than at upload.
 */

/** Verified against the live botocore `MediaFormat` enum. */
export const TRANSCRIBE_FORMATS = [
  'mp3',
  'mp4',
  'wav',
  'flac',
  'ogg',
  'amr',
  'webm',
  'm4a',
] as const;

export type MediaFormat = (typeof TRANSCRIBE_FORMATS)[number];

/**
 * MIME types seen in practice. Browsers are inconsistent about `.m4a`
 * (`audio/x-m4a`, `audio/mp4`, or an empty string), and MediaRecorder appends
 * codec parameters, e.g. `audio/webm;codecs=opus`.
 */
const MIME_TO_FORMAT: Record<string, MediaFormat> = {
  'audio/webm': 'webm',
  'video/webm': 'webm',
  'audio/ogg': 'ogg',
  'application/ogg': 'ogg',
  'audio/mp4': 'mp4',
  'video/mp4': 'mp4',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/amr': 'amr',
};

const EXT_TO_FORMAT: Record<string, MediaFormat> = {
  webm: 'webm',
  ogg: 'ogg',
  oga: 'ogg',
  opus: 'ogg',
  mp4: 'mp4',
  m4a: 'm4a',
  mp3: 'mp3',
  mpga: 'mp3',
  wav: 'wav',
  flac: 'flac',
  amr: 'amr',
  mov: 'mp4',
};

/**
 * Picks the Transcribe format for an upload, preferring the declared MIME type
 * and falling back to the file extension.
 *
 * Note the m4a/mp4 asymmetry: `audio/mp4` is reported for both real `.m4a`
 * files and Safari recordings. Both decode identically as `mp4` for Transcribe,
 * so the extension only refines the label, never correctness.
 */
export function resolveMediaFormat(
  contentType: string | undefined,
  filename: string | undefined,
): MediaFormat | undefined {
  const base = contentType?.split(';')[0]?.trim().toLowerCase();
  if (base && MIME_TO_FORMAT[base]) {
    const fromMime = MIME_TO_FORMAT[base]!;
    // `audio/mp4` covers .m4a too; trust the extension when it is more specific.
    if (fromMime === 'mp4') {
      const ext = extensionOf(filename);
      if (ext === 'm4a') return 'm4a';
    }
    return fromMime;
  }

  const ext = extensionOf(filename);
  return ext ? EXT_TO_FORMAT[ext] : undefined;
}

function extensionOf(filename: string | undefined): string | undefined {
  if (!filename) return undefined;
  const dot = filename.lastIndexOf('.');
  if (dot < 0) return undefined;
  return filename.slice(dot + 1).toLowerCase();
}

/** Only containers that can carry an mvhd atom are worth parsing for a timestamp. */
export function mayContainMvhd(format: MediaFormat | undefined): boolean {
  return format === 'mp4' || format === 'm4a';
}
