/** Upload control: presign, PUT, then let the pipeline take over. */
import { useRef, useState } from 'react';
import { api, uploadToPresignedUrl } from '../api';

interface Props {
  onUploaded: () => void;
}

export function UploadBox({ onUploaded }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number>();
  const [error, setError] = useState<string>();
  const [hint, setHint] = useState('');
  const [dragging, setDragging] = useState(false);

  async function upload(file: File) {
    setError(undefined);
    setProgress(0);
    try {
      // Browsers report .m4a as audio/x-m4a, audio/mp4, or '' — send whatever we
      // detected and reuse the exact value the server signed.
      const detected = file.type || 'audio/m4a';
      const { url, contentType, meetingId } = await api.createUpload({
        filename: file.name,
        contentType: detected,
        ...(hint ? { recordedAtHint: new Date(hint).toISOString() } : {}),
      });
      await uploadToPresignedUrl(url, file, contentType, setProgress);
      console.log(`Uploaded ${file.name} as meeting ${meetingId}`);
      setProgress(undefined);
      setHint('');
      onUploaded();
    } catch (err) {
      setError((err as Error).message);
      setProgress(undefined);
    }
  }

  return (
    <div
      className={`upload ${dragging ? 'dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const file = e.dataTransfer.files[0];
        if (file) void upload(file);
      }}
    >
      <input
        ref={inputRef}
        type="file"
        accept="audio/*,video/mp4,.m4a,.mp3,.wav,.mp4"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void upload(file);
          e.target.value = '';
        }}
      />

      {progress === undefined ? (
        <>
          <button className="primary" onClick={() => inputRef.current?.click()}>
            녹음 파일 업로드
          </button>
          <span className="muted">또는 여기로 끌어다 놓기</span>
          <details className="hint-box">
            <summary>녹음 시각 직접 지정 (선택)</summary>
            <p className="muted">
              보통은 비워 두세요. 파일 내부 메타데이터에서 실제 녹음 시각을 읽습니다. 메타데이터가
              없는 파일만 여기에 입력하세요.
            </p>
            <input
              type="datetime-local"
              value={hint}
              onChange={(e) => setHint(e.target.value)}
            />
          </details>
        </>
      ) : (
        <div className="progress">
          <div className="bar" style={{ width: `${Math.round(progress * 100)}%` }} />
          <span>{Math.round(progress * 100)}%</span>
        </div>
      )}

      {error && <div className="alert error">{error}</div>}
    </div>
  );
}
