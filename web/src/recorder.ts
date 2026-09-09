/**
 * In-browser recording via MediaRecorder.
 *
 * Container choice matters downstream: Chrome and Firefox produce `webm`, Safari
 * produces `mp4`. Both are Transcribe formats, but neither is `m4a`, so the
 * server derives the format from the mime type reported here rather than
 * assuming one.
 */

/** Preference order: Opus in WebM is the best-supported combination. */
const CANDIDATE_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4', // Safari
  'audio/ogg;codecs=opus',
];

export function isRecordingSupported(): boolean {
  return (
    typeof MediaRecorder !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia
  );
}

/** The first candidate the browser admits to supporting. */
export function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  return CANDIDATE_TYPES.find((t) => MediaRecorder.isTypeSupported(t));
}

/** The file extension matching a recorder mime type, for the upload filename. */
export function extensionFor(mimeType: string): string {
  const base = mimeType.split(';')[0]?.trim().toLowerCase();
  if (base === 'audio/mp4') return 'm4a';
  if (base === 'audio/ogg') return 'ogg';
  return 'webm';
}

export interface Recording {
  blob: Blob;
  mimeType: string;
  /** When recording actually began — the meeting's true start time. */
  startedAtUtc: string;
  /** Wall-clock seconds excluding paused stretches. */
  durationSec: number;
}

export class RecorderError extends Error {}

/**
 * Wraps MediaRecorder with the bookkeeping the calendar needs: the real start
 * instant and a duration that excludes paused time.
 */
export class MeetingRecorder {
  private recorder?: MediaRecorder;
  private stream?: MediaStream;
  private chunks: Blob[] = [];
  private startedAtMs = 0;
  private accumulatedMs = 0;
  private resumedAtMs = 0;
  private mimeType = '';

  get state(): 'inactive' | 'recording' | 'paused' {
    return this.recorder?.state ?? 'inactive';
  }

  /** Seconds recorded so far, excluding pauses. */
  get elapsedSec(): number {
    const running = this.state === 'recording' ? Date.now() - this.resumedAtMs : 0;
    return (this.accumulatedMs + running) / 1000;
  }

  async start(): Promise<void> {
    if (!isRecordingSupported()) {
      throw new RecorderError('이 브라우저는 녹음을 지원하지 않습니다.');
    }

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          // Meeting audio, not music: these make speech far more legible.
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      const name = (err as DOMException).name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        throw new RecorderError('마이크 권한이 거부되었습니다. 브라우저 설정에서 허용해 주세요.');
      }
      if (name === 'NotFoundError') {
        throw new RecorderError('사용할 수 있는 마이크를 찾을 수 없습니다.');
      }
      throw new RecorderError(`마이크를 열 수 없습니다: ${(err as Error).message}`);
    }

    const mimeType = pickMimeType();
    this.recorder = new MediaRecorder(this.stream, mimeType ? { mimeType } : undefined);
    // Read it back from the recorder: the browser may have chosen differently.
    this.mimeType = this.recorder.mimeType || mimeType || 'audio/webm';

    this.chunks = [];
    this.recorder.ondataavailable = (e) => {
      if (e.data.size > 0) this.chunks.push(e.data);
    };

    // A timeslice means data arrives periodically instead of only at stop, so a
    // crashed or closed tab does not lose the entire recording.
    this.recorder.start(5000);
    this.startedAtMs = Date.now();
    this.resumedAtMs = this.startedAtMs;
    this.accumulatedMs = 0;
  }

  pause(): void {
    if (this.recorder?.state !== 'recording') return;
    this.recorder.pause();
    this.accumulatedMs += Date.now() - this.resumedAtMs;
  }

  resume(): void {
    if (this.recorder?.state !== 'paused') return;
    this.recorder.resume();
    this.resumedAtMs = Date.now();
  }

  /** Stops and returns the recording. Always releases the microphone. */
  async stop(): Promise<Recording> {
    const recorder = this.recorder;
    if (!recorder || recorder.state === 'inactive') {
      throw new RecorderError('녹음이 시작되지 않았습니다.');
    }

    if (recorder.state === 'recording') {
      this.accumulatedMs += Date.now() - this.resumedAtMs;
    }

    const blob = await new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => resolve(new Blob(this.chunks, { type: this.mimeType }));
      recorder.onerror = () => reject(new RecorderError('녹음 중 오류가 발생했습니다.'));
      recorder.stop();
    }).finally(() => this.release());

    if (blob.size === 0) throw new RecorderError('녹음된 오디오가 없습니다.');

    return {
      blob,
      mimeType: this.mimeType,
      startedAtUtc: new Date(this.startedAtMs).toISOString(),
      durationSec: this.accumulatedMs / 1000,
    };
  }

  /** Abandons the recording and releases the microphone. */
  cancel(): void {
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.onstop = null;
      this.recorder.stop();
    }
    this.release();
    this.chunks = [];
  }

  /** Stops every track, which is what turns off the browser's recording indicator. */
  private release(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = undefined;
    this.recorder = undefined;
  }
}
