/**
 * In-browser recording via MediaRecorder.
 *
 * Chunks are written to IndexedDB as they arrive rather than accumulated in
 * memory. That is the difference between "the tab died and the meeting is gone"
 * and "reopen the page and the recording is still there".
 *
 * Container choice matters downstream: Chrome and Firefox produce `webm`, Safari
 * produces `mp4`. Both are Transcribe formats, but neither is `m4a`, so the
 * server derives the format from the mime type reported here rather than
 * assuming one.
 */
import {
  appendChunk,
  createSession,
  holdRecordingLock,
  requestPersistentStorage,
  updateSession,
} from './recordingStore';

/** Preference order: Opus in WebM is the best-supported combination. */
const CANDIDATE_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4', // Safari
  'audio/ogg;codecs=opus',
];

/**
 * How often MediaRecorder hands over data. Five seconds bounds worst-case loss
 * to the last five seconds while keeping writes infrequent.
 */
const TIMESLICE_MS = 5000;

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

export class RecorderError extends Error {}

/**
 * Wraps MediaRecorder with the bookkeeping the calendar needs — the real start
 * instant and a duration excluding paused time — and persists as it goes.
 */
export class MeetingRecorder {
  private recorder?: MediaRecorder;
  private stream?: MediaStream;
  private startedAtMs = 0;
  private accumulatedMs = 0;
  private resumedAtMs = 0;
  private mimeType = '';
  private sessionId = '';
  /** Tracks in-flight IndexedDB writes so stop() can wait for them. */
  private pendingWrites: Array<Promise<unknown>> = [];
  /** Tells other tabs this recording is taken; see `holdRecordingLock`. */
  private releaseLock?: () => Promise<void>;

  get state(): 'inactive' | 'recording' | 'paused' {
    return this.recorder?.state ?? 'inactive';
  }

  /** Seconds recorded so far, excluding pauses. */
  get elapsedSec(): number {
    const running = this.state === 'recording' ? Date.now() - this.resumedAtMs : 0;
    return (this.accumulatedMs + running) / 1000;
  }

  get id(): string {
    return this.sessionId;
  }

  async start(): Promise<string> {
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

    const preferred = pickMimeType();
    this.recorder = new MediaRecorder(this.stream, preferred ? { mimeType: preferred } : undefined);
    // Read it back from the recorder: the browser may have chosen differently.
    this.mimeType = this.recorder.mimeType || preferred || 'audio/webm';

    this.startedAtMs = Date.now();
    this.resumedAtMs = this.startedAtMs;
    this.accumulatedMs = 0;
    this.pendingWrites = [];
    this.sessionId = `rec-${this.startedAtMs}-${Math.random().toString(36).slice(2, 8)}`;
    // Held before the session row exists, so no other tab sees the row unowned.
    // Granted at once in practice; the cap is so that a browser slow to grant it
    // costs a second at worst, never the recording.
    const lock = holdRecordingLock(this.sessionId);
    this.releaseLock = lock.release;
    await Promise.race([lock.acquired, new Promise((resolve) => setTimeout(resolve, 1000))]);

    // Ask before recording starts, so the grant covers the whole session.
    void requestPersistentStorage();

    try {
      await createSession({
        id: this.sessionId,
        startedAtUtc: new Date(this.startedAtMs).toISOString(),
        mimeType: this.mimeType,
        durationSec: 0,
        state: 'recording',
        updatedAtMs: Date.now(),
      });
    } catch (err) {
      // Nothing is being recorded, so neither the microphone nor the claim may
      // outlast this call.
      this.releaseMedia();
      void this.releaseClaim();
      throw err;
    }

    this.recorder.ondataavailable = (e) => {
      if (e.data.size === 0) return;
      // Fire-and-forget, but tracked: stop() awaits these so the final chunk is
      // never dropped.
      const write = appendChunk(this.sessionId, e.data).catch((err) => {
        console.error('Could not persist a recording chunk', err);
      });
      this.pendingWrites.push(write);
    };

    this.recorder.start(TIMESLICE_MS);
    return this.sessionId;
  }

  pause(): void {
    if (this.recorder?.state !== 'recording') return;
    this.recorder.pause();
    this.accumulatedMs += Date.now() - this.resumedAtMs;
    void updateSession(this.sessionId, { durationSec: this.accumulatedMs / 1000 });
  }

  resume(): void {
    if (this.recorder?.state !== 'paused') return;
    this.recorder.resume();
    this.resumedAtMs = Date.now();
  }

  /** Persists elapsed time periodically, so a crash leaves a sane duration. */
  checkpoint(): void {
    if (this.state !== 'recording') return;
    void updateSession(this.sessionId, { durationSec: this.elapsedSec });
  }

  /**
   * Stops recording and marks the session complete.
   *
   * The audio stays in IndexedDB: the caller uploads it and deletes the session
   * only on success, so a failed upload is retryable rather than fatal. The claim
   * stays too, so no other tab offers the recording while it uploads; the caller
   * lets go with `releaseClaim` once the upload has settled.
   */
  async stop(): Promise<{ sessionId: string; durationSec: number; startedAtUtc: string; mimeType: string }> {
    const recorder = this.recorder;
    if (!recorder || recorder.state === 'inactive') {
      throw new RecorderError('녹음이 시작되지 않았습니다.');
    }

    if (recorder.state === 'recording') {
      this.accumulatedMs += Date.now() - this.resumedAtMs;
    }

    await new Promise<void>((resolve, reject) => {
      recorder.onstop = () => resolve();
      recorder.onerror = () => reject(new RecorderError('녹음 중 오류가 발생했습니다.'));
      // requestData flushes whatever is buffered before the final stop event.
      if (recorder.state !== 'inactive') recorder.requestData();
      recorder.stop();
    }).finally(() => this.releaseMedia());

    // The last ondataavailable fires around stop; wait for its write to land.
    await Promise.all(this.pendingWrites);

    const durationSec = this.accumulatedMs / 1000;
    await updateSession(this.sessionId, { state: 'complete', durationSec });

    return {
      sessionId: this.sessionId,
      durationSec,
      startedAtUtc: new Date(this.startedAtMs).toISOString(),
      mimeType: this.mimeType,
    };
  }

  /** Stops recording without marking it complete; the audio stays recoverable. */
  abandon(): void {
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.onstop = null;
      this.recorder.stop();
    }
    this.releaseMedia();
    void this.releaseClaim();
  }

  /** Lets other tabs act on the recording again. Safe to call more than once. */
  async releaseClaim(): Promise<void> {
    const release = this.releaseLock;
    this.releaseLock = undefined;
    await release?.();
  }

  /** Stops every track, which is what turns off the browser's recording indicator. */
  private releaseMedia(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = undefined;
    this.recorder = undefined;
  }
}
