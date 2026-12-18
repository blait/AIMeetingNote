/**
 * The two ways a meeting enters the calendar: record it live, or upload a file
 * and say when it happened.
 */
import { useEffect, useRef, useState } from 'react';
import { api, isAlreadyUploaded, uploadToPresignedUrl } from '../api';
import { MeetingRecorder, extensionFor, isRecordingSupported } from '../recorder';
import { assembleBlob, deleteSession, getSession, updateSession } from '../recordingStore';
import { formatElapsed, fromLocalInputValue, toLocalInputValue } from '../time';

interface Props {
  /** The day the calendar is showing, so the form prefills somewhere sensible. */
  anchorDay: string;
  onCreated: () => void;
  /** Tells the parent to re-read the local recording store. */
  onRecordingStored: () => void;
  /** Reports which local recording is live, so the pending list can skip it. */
  onActiveSessionChange: (sessionId?: string) => void;
  /** Errors render outside the header, which has no room for a long message. */
  onError: (message: string) => void;
}

type Phase = 'idle' | 'recording' | 'paused' | 'uploading';

export function CaptureBar({
  anchorDay,
  onCreated,
  onRecordingStored,
  onActiveSessionChange,
  onError,
}: Props) {
  const fileInput = useRef<HTMLInputElement>(null);
  const recorder = useRef<MeetingRecorder | null>(null);

  const [phase, setPhase] = useState<Phase>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [progress, setProgress] = useState<number>();
  const [error, setError] = useState<string>();
  const [showForm, setShowForm] = useState(false);
  const [dragging, setDragging] = useState(false);

  // Upload form: an explicit meeting time, since a file carries no reliable one.
  const [pendingFile, setPendingFile] = useState<File>();
  const [startLocal, setStartLocal] = useState('');
  const [title, setTitle] = useState('');
  const [attendees, setAttendees] = useState('');

  // Drive the live timer while recording.
  useEffect(() => {
    if (phase !== 'recording') return;
    const timer = setInterval(() => setElapsed(recorder.current?.elapsedSec ?? 0), 200);
    return () => clearInterval(timer);
  }, [phase]);

  // Persist elapsed time periodically, so an abrupt end leaves a sane duration.
  useEffect(() => {
    if (phase !== 'recording') return;
    const timer = setInterval(() => recorder.current?.checkpoint(), 10_000);
    return () => clearInterval(timer);
  }, [phase]);

  // Release the microphone on unmount, but keep the audio: abandon() stops the
  // tracks without discarding what has been stored.
  useEffect(() => () => recorder.current?.abandon(), []);

  // Losing an in-progress recording to an accidental navigation would be costly.
  useEffect(() => {
    if (phase !== 'recording' && phase !== 'paused') return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [phase]);

  async function beginRecording() {
    setError(undefined);
    const rec = new MeetingRecorder();
    try {
      const sessionId = await rec.start();
      recorder.current = rec;
      setElapsed(0);
      setPhase('recording');
      // Mark it live before refreshing, so the pending list does not prune a
      // recording that has not produced its first chunk yet.
      onActiveSessionChange(sessionId);
      onRecordingStored();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  /**
   * Stops recording and uploads.
   *
   * The audio is already in IndexedDB by this point, so a failed upload leaves a
   * recoverable recording in the pending list rather than losing the meeting.
   */
  async function finishRecording() {
    const rec = recorder.current;
    if (!rec) return;
    setPhase('uploading');
    setError(undefined);
    try {
      const result = await rec.stop();
      recorder.current = null;
      // Still this tab's until the upload settles. Letting go here put the very
      // recording being uploaded into the pending list, here and in every other
      // tab, with an upload button — and pressing it made a second meeting.

      const session = await getSession(result.sessionId);
      if (!session) throw new Error('녹음을 찾을 수 없습니다.');

      const blob = await assembleBlob(session);
      const stamp = toLocalInputValue(result.startedAtUtc).replace(/[-:T]/g, '').slice(0, 12);
      const filename = `recording-${stamp}.${extensionFor(result.mimeType)}`;
      const file = new File([blob], filename, { type: result.mimeType });

      await send(
        file,
        {
          startUtc: result.startedAtUtc,
          durationSec: result.durationSec,
          // The recorder observed the start directly, so it outranks inference.
          timeSource: 'recorder',
        },
        result.sessionId,
      );
    } catch (err) {
      setError(`${(err as Error).message} 아래 목록에서 다시 업로드할 수 있습니다.`);
      setPhase('idle');
    } finally {
      // Let go before the list looks again, or it would see the claim still held
      // and call this tab's own recording busy elsewhere.
      await rec.releaseClaim();
      onActiveSessionChange(undefined);
      onRecordingStored();
    }
  }

  /** Stops recording but keeps the audio, so nothing is destroyed by accident. */
  function stopWithoutUploading() {
    recorder.current?.abandon();
    recorder.current = null;
    setPhase('idle');
    setElapsed(0);
    onActiveSessionChange(undefined);
    onRecordingStored();
  }

  /** Presign, upload, and let the pipeline take it from there. */
  async function send(
    file: File,
    opts: {
      startUtc?: string;
      durationSec?: number;
      timeSource?: 'user' | 'recorder';
      title?: string;
      attendees?: string[];
    },
    /** Local recording to clear once the upload is confirmed. */
    sessionId?: string,
  ) {
    setProgress(0);
    try {
      try {
        // Browsers report .m4a as audio/x-m4a, audio/mp4, or nothing at all, so we
        // reuse the exact Content-Type the server signed.
        const { url, contentType } = await api.createUpload({
          filename: file.name,
          contentType: file.type || 'application/octet-stream',
          ...opts,
        });
        await uploadToPresignedUrl(url, file, contentType, setProgress);
      } catch (err) {
        // The server has this recording already, so there is nothing left to send.
        if (!(sessionId && isAlreadyUploaded(err))) throw err;
      }
      // Only delete the local copy after the bytes are safely in S3.
      if (sessionId) {
        await deleteSession(sessionId);
        onRecordingStored();
      }
      resetForm();
      onCreated();
    } catch (err) {
      const message = (err as Error).message;
      setError(message);
      if (sessionId) {
        await updateSession(sessionId, { lastError: message }).catch(() => undefined);
        onRecordingStored();
      }
      throw err;
    } finally {
      setProgress(undefined);
      setPhase('idle');
    }
  }

  function resetForm() {
    setPendingFile(undefined);
    setShowForm(false);
    setTitle('');
    setAttendees('');
    setStartLocal('');
  }

  /** Opens the form, prefilling a plausible time for the day on screen. */
  function chooseFile(file: File) {
    setError(undefined);
    setPendingFile(file);
    // 09:00 on the visible day is a better guess than "now" when browsing a
    // past week, and the user confirms it either way.
    setStartLocal(`${anchorDay}T09:00`);
    setShowForm(true);
  }

  function submitForm() {
    if (!pendingFile) return;
    const startUtc = fromLocalInputValue(startLocal);
    if (!startUtc) {
      setError('회의 시작 일시를 입력해 주세요.');
      return;
    }
    setPhase('uploading');
    // send() rethrows so the recording path can react; the error is already
    // displayed, so swallow it here.
    void send(pendingFile, {
      startUtc,
      timeSource: 'user',
      title: title.trim() || undefined,
      attendees: attendees
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean),
    }).catch(() => undefined);
  }

  const busy = phase === 'uploading' || progress !== undefined;

  // Errors are reported upward rather than rendered here: this component sits in
  // the header, where a long message squeezed the sibling text into a vertical
  // column one character wide.
  useEffect(() => {
    if (error) onError(error);
  }, [error, onError]);

  return (
    <div className={`capture ${dragging ? 'dragging' : ''}`}>
      <div
        className="capture-main"
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const file = e.dataTransfer.files[0];
          if (file) chooseFile(file);
        }}
      >
        {phase === 'recording' || phase === 'paused' ? (
          <div className="rec-live">
            <span className={`rec-dot ${phase === 'recording' ? 'on' : ''}`} />
            <span className="rec-time">{formatElapsed(elapsed)}</span>
            {phase === 'recording' ? (
              <button
                className="ghost small"
                onClick={() => {
                  recorder.current?.pause();
                  setPhase('paused');
                }}
              >
                일시정지
              </button>
            ) : (
              <button
                className="ghost small"
                onClick={() => {
                  recorder.current?.resume();
                  setPhase('recording');
                }}
              >
                계속
              </button>
            )}
            <button className="primary small" onClick={() => void finishRecording()}>
              종료 후 전사
            </button>
            <button
              className="ghost small"
              onClick={stopWithoutUploading}
              title="녹음을 멈추고 보관합니다 (삭제하지 않음)"
            >
              중단
            </button>
          </div>
        ) : busy ? (
          <div className="progress">
            <div className="bar" style={{ width: `${Math.round((progress ?? 0) * 100)}%` }} />
            <span>{progress !== undefined ? `${Math.round(progress * 100)}%` : '처리 중…'}</span>
          </div>
        ) : (
          <>
            {isRecordingSupported() ? (
              <button className="primary" onClick={() => void beginRecording()}>
                ● 녹음 시작
              </button>
            ) : (
              <span className="hint" title="HTTPS와 MediaRecorder 지원이 필요합니다">
                이 브라우저에서는 녹음을 쓸 수 없습니다
              </span>
            )}
            <button className="ghost" onClick={() => fileInput.current?.click()}>
              파일 업로드
            </button>
            <span className="hint drag-hint">끌어다 놓기도 됩니다</span>
          </>
        )}

        <input
          ref={fileInput}
          type="file"
          accept="audio/*,video/mp4,.m4a,.mp3,.wav,.mp4,.webm,.ogg,.flac"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) chooseFile(file);
            e.target.value = '';
          }}
        />
      </div>

      {showForm && pendingFile && (
        <div className="capture-form">
          <div className="cf-file">
            <strong>{pendingFile.name}</strong>
            <span className="muted">{(pendingFile.size / 1024 / 1024).toFixed(1)} MB</span>
          </div>

          <label>
            <span>회의 시작 일시 *</span>
            <input
              type="datetime-local"
              value={startLocal}
              onChange={(e) => setStartLocal(e.target.value)}
              required
            />
          </label>
          <p className="cf-hint">
            길이는 파일에서 읽어 종료 시각을 계산합니다. 녹음 시각이 파일에 들어 있으면
            (아이폰 음성 메모 등) 그 값을 우선합니다.
          </p>

          <label>
            <span>회의명</span>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="비워 두면 전사 후 자동 생성"
            />
          </label>

          <label>
            <span>참석자</span>
            <input
              value={attendees}
              onChange={(e) => setAttendees(e.target.value)}
              placeholder="쉼표로 구분 — 화자 이름 추정에 사용됩니다"
            />
          </label>

          <div className="cf-actions">
            <button className="primary" onClick={submitForm}>
              업로드
            </button>
            <button className="ghost" onClick={resetForm}>
              취소
            </button>
          </div>
        </div>
      )}

    </div>
  );
}
