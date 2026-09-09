/**
 * The two ways a meeting enters the calendar: record it live, or upload a file
 * and say when it happened.
 */
import { useEffect, useRef, useState } from 'react';
import { api, uploadToPresignedUrl } from '../api';
import { MeetingRecorder, extensionFor, isRecordingSupported } from '../recorder';
import { formatElapsed, fromLocalInputValue, toLocalInputValue } from '../time';

interface Props {
  /** The day the calendar is showing, so the form prefills somewhere sensible. */
  anchorDay: string;
  onCreated: () => void;
}

type Phase = 'idle' | 'recording' | 'paused' | 'uploading';

export function CaptureBar({ anchorDay, onCreated }: Props) {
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

  // Releasing the microphone on unmount also clears the browser's recording dot.
  useEffect(() => () => recorder.current?.cancel(), []);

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
      await rec.start();
      recorder.current = rec;
      setElapsed(0);
      setPhase('recording');
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function finishRecording() {
    const rec = recorder.current;
    if (!rec) return;
    setPhase('uploading');
    setError(undefined);
    try {
      const result = await rec.stop();
      recorder.current = null;

      const stamp = toLocalInputValue(result.startedAtUtc).replace(/[-:T]/g, '').slice(0, 12);
      const filename = `recording-${stamp}.${extensionFor(result.mimeType)}`;
      const file = new File([result.blob], filename, { type: result.mimeType });

      await send(file, {
        startUtc: result.startedAtUtc,
        durationSec: result.durationSec,
        // The recorder observed the start directly, so it outranks any inference.
        timeSource: 'recorder',
      });
    } catch (err) {
      setError((err as Error).message);
      setPhase('idle');
    }
  }

  function discardRecording() {
    recorder.current?.cancel();
    recorder.current = null;
    setPhase('idle');
    setElapsed(0);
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
  ) {
    setProgress(0);
    try {
      // Browsers report .m4a as audio/x-m4a, audio/mp4, or nothing at all, so we
      // reuse the exact Content-Type the server signed.
      const { url, contentType } = await api.createUpload({
        filename: file.name,
        contentType: file.type || 'application/octet-stream',
        ...opts,
      });
      await uploadToPresignedUrl(url, file, contentType, setProgress);
      resetForm();
      onCreated();
    } catch (err) {
      setError((err as Error).message);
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
    void send(pendingFile, {
      startUtc,
      timeSource: 'user',
      title: title.trim() || undefined,
      attendees: attendees
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean),
    });
  }

  const busy = phase === 'uploading' || progress !== undefined;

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
                onClick={() => {
                  recorder.current?.pause();
                  setPhase('paused');
                }}
              >
                일시정지
              </button>
            ) : (
              <button
                onClick={() => {
                  recorder.current?.resume();
                  setPhase('recording');
                }}
              >
                계속
              </button>
            )}
            <button className="primary" onClick={() => void finishRecording()}>
              녹음 종료 후 전사
            </button>
            <button className="ghost" onClick={discardRecording}>
              취소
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
              <span className="muted" title="HTTPS와 MediaRecorder 지원이 필요합니다">
                이 브라우저에서는 녹음을 쓸 수 없습니다
              </span>
            )}
            <button onClick={() => fileInput.current?.click()}>파일 업로드</button>
            <span className="muted">또는 여기로 끌어다 놓기</span>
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
          <p className="muted cf-hint">
            길이는 파일에서 자동으로 읽어 종료 시각을 계산합니다. 아이폰 음성 메모처럼 녹음 시각이
            파일에 들어 있으면 그 값을 우선 사용합니다.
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

      {error && <div className="alert error">{error}</div>}
    </div>
  );
}
