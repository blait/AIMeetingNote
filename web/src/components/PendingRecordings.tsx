/**
 * Recordings that exist on this device but are not yet on the server.
 *
 * Without this, a failed upload or a recording interrupted by a dropped
 * connection was invisible and unrecoverable. Anything still in IndexedDB is
 * listed here with three ways out: retry the upload, save the audio to disk, or
 * discard it deliberately.
 */
import { useCallback, useEffect, useState } from 'react';
import { api, uploadToPresignedUrl } from '../api';
import {
  assembleBlob,
  deleteSession,
  listSessions,
  sessionSize,
  updateSession,
} from '../recordingStore';
import type { RecordingSession } from '../recordingStore';
import { recoverOrphanedChunks } from '../recovery';
import { extensionFor } from '../recorder';
import { formatElapsed, kstDateTime, toLocalInputValue } from '../time';

interface Row extends RecordingSession {
  bytes: number;
}

interface Props {
  /** Bumped by the parent after a recording finishes, to re-read the store. */
  reloadKey: number;
  /**
   * The recording currently in progress, if any. It is excluded from this list —
   * the header already shows it live — while a session merely *left* in the
   * recording state (a page that died mid-recording) is included as orphaned.
   */
  activeSessionId?: string;
  onUploaded: () => void;
}

/** KB below a megabyte, so a short clip does not read as "0.0 MB". */
function formatBytes(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.round(bytes / 1024)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function filenameFor(session: RecordingSession): string {
  const stamp = toLocalInputValue(session.startedAtUtc).replace(/[-:T]/g, '').slice(0, 12);
  return `recording-${stamp}.${extensionFor(session.mimeType)}`;
}

export function PendingRecordings({ reloadKey, activeSessionId, onUploaded }: Props) {
  const [rows, setRows] = useState<Row[]>([]);
  const [busyId, setBusyId] = useState<string>();
  const [progress, setProgress] = useState<number>();
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      // Audio whose session row was lost still has its chunks on disk; rebuild
      // the row so it becomes visible and uploadable again.
      //
      // Never fatal: repair is a nicety, and letting it throw here used to put a
      // raw IndexedDB message across the top of the app — for a user who had no
      // local recordings at all and nothing to repair.
      try {
        const recovered = await recoverOrphanedChunks();
        if (recovered > 0) {
          console.log(`Recovered ${recovered} orphaned recording(s)`);
        }
      } catch (err) {
        console.warn('Could not check for orphaned recordings', err);
      }

      const sessions = await listSessions();
      const withSize = await Promise.all(
        sessions.map(async (s) => ({ ...s, bytes: await sessionSize(s.id) })),
      );
      // The in-progress recording is never listed or pruned here. It has no
      // chunks yet — MediaRecorder only hands over data every few seconds — so
      // treating it as empty deleted live recordings outright.
      const candidates = withSize.filter((r) => r.id !== activeSessionId);

      // Below this there is no recoverable audio: a stray tap on record, not a
      // meeting. Orphaned recordings are kept regardless of state.
      const MIN_USEFUL_BYTES = 2048;
      for (const row of candidates) {
        if (row.bytes < MIN_USEFUL_BYTES) void deleteSession(row.id).catch(() => undefined);
      }

      setRows(candidates.filter((r) => r.bytes >= MIN_USEFUL_BYTES));
      setError(undefined);
    } catch (err) {
      // This is browser-local storage, not the user's meetings. Say so, rather
      // than showing a bare DOMException that reads like the app is down.
      console.warn('Could not read local recordings', err);
      setRows([]);
      setError('이 브라우저의 녹음 저장소를 읽지 못했습니다. 서버에 저장된 회의는 정상입니다.');
    }
  }, [activeSessionId]);

  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  async function upload(row: Row) {
    setBusyId(row.id);
    setError(undefined);
    setProgress(0);
    try {
      const blob = await assembleBlob(row);
      const file = new File([blob], filenameFor(row), { type: row.mimeType });

      const { url, contentType } = await api.createUpload({
        filename: file.name,
        contentType: row.mimeType,
        startUtc: row.startedAtUtc,
        durationSec: row.durationSec,
        // The recorder observed the start directly, so it outranks any inference.
        timeSource: 'recorder',
      });
      await uploadToPresignedUrl(url, file, contentType, setProgress);

      // Only now is it safe to drop the local copy.
      await deleteSession(row.id);
      await load();
      onUploaded();
    } catch (err) {
      const message = (err as Error).message;
      setError(message);
      // Record why it failed so the row explains itself after a reload.
      await updateSession(row.id, { lastError: message }).catch(() => undefined);
      await load();
    } finally {
      setBusyId(undefined);
      setProgress(undefined);
    }
  }

  /** Escape hatch: get the audio off the device even if the API is unreachable. */
  async function download(row: Row) {
    setError(undefined);
    try {
      const blob = await assembleBlob(row);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filenameFor(row);
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function discard(row: Row) {
    if (!window.confirm(`이 녹음(${formatBytes(row.bytes)})을 완전히 삭제할까요? 복구할 수 없습니다.`))
      return;
    await deleteSession(row.id);
    await load();
  }

  if (rows.length === 0) return null;

  return (
    <div className="pending">
      <div className="pending-head">
        <strong>업로드되지 않은 녹음 {rows.length}건</strong>
        <span className="muted small">
          이 브라우저에만 저장되어 있습니다. 업로드하면 전사가 시작됩니다.
        </span>
      </div>

      {error && <div className="alert error">{error}</div>}

      {rows.map((row) => (
        <div key={row.id} className="pending-row">
          <div className="pr-info">
            <strong>{kstDateTime(row.startedAtUtc)}</strong>
            <span className="muted small">
              {formatElapsed(row.durationSec)} · {formatBytes(row.bytes)}
              {row.state === 'recording' && ' · 녹음 중 중단됨'}
            </span>
            {row.lastError && (
              <span className="pr-error">
                {row.lastError.startsWith('세션 정보가') ? row.lastError : `업로드 실패: ${row.lastError}`}
              </span>
            )}
          </div>

          {busyId === row.id ? (
            <div className="progress small-bar">
              <div className="bar" style={{ width: `${Math.round((progress ?? 0) * 100)}%` }} />
              <span>{Math.round((progress ?? 0) * 100)}%</span>
            </div>
          ) : (
            <div className="pr-actions">
              <button className="primary small" disabled={!!busyId} onClick={() => void upload(row)}>
                업로드
              </button>
              <button className="ghost small" disabled={!!busyId} onClick={() => void download(row)}>
                파일로 저장
              </button>
              <button
                className="ghost small danger"
                disabled={!!busyId}
                onClick={() => void discard(row)}
              >
                삭제
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
