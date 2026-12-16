/**
 * Recordings that exist on this device but are not yet on the server.
 *
 * Without this, a failed upload or a recording interrupted by a dropped
 * connection was invisible and unrecoverable. Anything still in IndexedDB is
 * listed here with three ways out: retry the upload, save the audio to disk, or
 * discard it deliberately.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, isAlreadyUploaded, uploadToPresignedUrl } from '../api';
import {
  assembleBlob,
  claimIfFree,
  deleteSession,
  listSessions,
  liveRecordingIds,
  sessionSize,
  updateSession,
} from '../recordingStore';
import type { RecordingSession } from '../recordingStore';
import { recoverOrphanedChunks } from '../recovery';
import { extensionFor } from '../recorder';
import { formatElapsed, kstDateTime, toLocalInputValue } from '../time';

interface Row extends RecordingSession {
  bytes: number;
  /**
   * Another tab of this browser is recording or uploading it right now. Nothing
   * here may touch it: uploading it makes a second meeting (or half of one), and
   * deleting only removes what has been stored so far — the recorder keeps writing
   * and the row returns on the next load.
   */
  liveElsewhere: boolean;
}

/** How often to look again while another tab is recording, to catch it finishing. */
const LIVE_RECHECK_MS = 15_000;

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
  /** The row being worked on and what is being done to it; one at a time. */
  const [busy, setBusy] = useState<{ id: string; action: 'upload' | 'delete' }>();
  const [progress, setProgress] = useState<number>();
  /** The row whose delete is waiting for a second, explicit click. */
  const [confirmingId, setConfirmingId] = useState<string>();
  const [error, setError] = useState<string>();
  /** Recordings this list has claimed itself, which are busy here, not elsewhere. */
  const ownClaims = useRef(new Set<string>());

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
      // After the sessions are read: a recording that starts in between is then
      // missing from the list rather than listed without its live marker.
      const live = await liveRecordingIds();
      const withSize = await Promise.all(
        sessions.map(async (s) => ({
          ...s,
          bytes: await sessionSize(s.id),
          liveElsewhere: live.has(s.id) && !ownClaims.current.has(s.id),
        })),
      );
      // The in-progress recording is never listed or pruned here. It has no
      // chunks yet — MediaRecorder only hands over data every few seconds — so
      // treating it as empty deleted live recordings outright.
      const candidates = withSize.filter((r) => r.id !== activeSessionId);

      // Below this there is no recoverable audio: a stray tap on record, not a
      // meeting. Orphaned recordings are kept regardless of state. A recording
      // live in another tab is as empty as this tab's own in its first seconds,
      // and is left alone for the same reason.
      const MIN_USEFUL_BYTES = 2048;
      for (const row of candidates) {
        if (row.bytes < MIN_USEFUL_BYTES && !row.liveElsewhere) {
          void deleteSession(row.id).catch(() => undefined);
        }
      }

      setRows(candidates.filter((r) => r.liveElsewhere || r.bytes >= MIN_USEFUL_BYTES));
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

  // A recording in another tab ends without telling this one. Look again while
  // one is listed, so its row turns into an ordinary one, or goes once uploaded.
  const watchingLive = rows.some((r) => r.liveElsewhere);
  useEffect(() => {
    if (!watchingLive) return;
    const timer = setInterval(() => void load(), LIVE_RECHECK_MS);
    return () => clearInterval(timer);
  }, [watchingLive, load]);

  /**
   * Claims a row for an upload or a delete. When another tab turns out to hold it,
   * the list is re-read instead, and the row then says which tab has it.
   */
  async function claim(row: Row): Promise<(() => Promise<void>) | undefined> {
    const release = await claimIfFree(row.id);
    if (!release) {
      await load();
      return undefined;
    }
    ownClaims.current.add(row.id);
    return async () => {
      await release();
      ownClaims.current.delete(row.id);
    };
  }

  async function upload(row: Row) {
    setConfirmingId(undefined);
    setError(undefined);
    const release = await claim(row);
    if (!release) return;
    setBusy({ id: row.id, action: 'upload' });
    setProgress(0);
    let failure: string | undefined;
    try {
      const blob = await assembleBlob(row);
      const file = new File([blob], filenameFor(row), { type: row.mimeType });

      try {
        const { url, contentType } = await api.createUpload({
          filename: file.name,
          contentType: row.mimeType,
          startUtc: row.startedAtUtc,
          durationSec: row.durationSec,
          // The recorder observed the start directly, so it outranks any inference.
          timeSource: 'recorder',
        });
        await uploadToPresignedUrl(url, file, contentType, setProgress);
      } catch (err) {
        // Already a meeting: the local copy is all that is left to clear.
        if (!isAlreadyUploaded(err)) throw err;
      }

      // Only now is it safe to drop the local copy.
      await deleteSession(row.id);
    } catch (err) {
      failure = (err as Error).message;
      // Record why it failed so the row explains itself after a reload.
      await updateSession(row.id, { lastError: failure }).catch(() => undefined);
    } finally {
      await release();
      await load();
      setBusy(undefined);
      setProgress(undefined);
    }
    // After the reload, which clears the banner.
    if (failure) setError(failure);
    else onUploaded();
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

  /**
   * Deletes a local recording, after the row's own confirm step.
   *
   * The confirmation is part of the row rather than `window.confirm`: a browser
   * that suppresses dialogs answers "no" without showing anything, and the button
   * then did nothing at all. A failure used to be just as silent — the rejection
   * went unhandled and the row simply stayed — so it is reported here.
   */
  async function discard(row: Row) {
    setConfirmingId(undefined);
    setError(undefined);
    const release = await claim(row);
    if (!release) return;
    setBusy({ id: row.id, action: 'delete' });
    setProgress(0);
    let failure: string | undefined;
    try {
      await deleteSession(row.id, setProgress);
    } catch (err) {
      console.warn('Could not delete a local recording', err);
      failure = `녹음을 삭제하지 못했습니다: ${(err as Error).message}`;
    } finally {
      await release();
      await load();
      setBusy(undefined);
      setProgress(undefined);
    }
    // After the reload, which clears the banner when it succeeds.
    if (failure) setError(failure);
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
              {row.state === 'recording' && !row.liveElsewhere && ' · 녹음 중 중단됨'}
            </span>
            {row.lastError && !row.liveElsewhere && (
              <span className="pr-error">
                {row.lastError.startsWith('세션 정보가') ? row.lastError : `업로드 실패: ${row.lastError}`}
              </span>
            )}
          </div>

          {row.liveElsewhere ? (
            <span className="pr-live small">
              {row.state === 'complete'
                ? '이 브라우저의 다른 탭에서 업로드 중입니다.'
                : '이 브라우저의 다른 탭에서 녹음 중입니다. 그 탭에서 정지하면 업로드됩니다.'}
            </span>
          ) : busy?.id === row.id ? (
            <div className="progress small-bar">
              <div className="bar" style={{ width: `${Math.round((progress ?? 0) * 100)}%` }} />
              <span>
                {busy.action === 'delete' && '삭제 중 '}
                {Math.round((progress ?? 0) * 100)}%
              </span>
            </div>
          ) : confirmingId === row.id ? (
            <div className="pr-actions pr-confirm">
              <span className="small">
                이 녹음({formatBytes(row.bytes)})을 완전히 삭제할까요? 복구할 수 없습니다.
              </span>
              <button className="ghost small danger" disabled={!!busy} onClick={() => void discard(row)}>
                삭제
              </button>
              {/* Last, where the first click landed, and focused: a double click or a
                  stray Enter cancels rather than confirms. */}
              <button className="ghost small" autoFocus onClick={() => setConfirmingId(undefined)}>
                취소
              </button>
            </div>
          ) : (
            <div className="pr-actions">
              <button className="primary small" disabled={!!busy} onClick={() => void upload(row)}>
                업로드
              </button>
              <button className="ghost small" disabled={!!busy} onClick={() => void download(row)}>
                파일로 저장
              </button>
              <button
                className="ghost small danger"
                disabled={!!busy}
                onClick={() => setConfirmingId(row.id)}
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
