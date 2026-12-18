/**
 * Where to get the Mac app, and how to open it the first time.
 *
 * The installer and its version come from /downloads/mac.json, written when a new
 * build is published (desktop/macos/publish.py).
 */
import { useEffect, useState } from 'react';
import { LinesSkeleton } from './Skeleton';

interface MacRelease {
  version: string;
  file: string;
  bytes: number;
  publishedAt: string;
}

export function MacAppDialog({ onClose }: { onClose: () => void }) {
  const [release, setRelease] = useState<MacRelease | null>();

  useEffect(() => {
    fetch('/downloads/mac.json', { cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<MacRelease>) : null))
      .then(setRelease)
      .catch(() => setRelease(null));
  }, []);

  return (
    <>
      <div className="modal-backdrop" onClick={onClose} />
      <div className="modal mac-dialog" role="dialog" aria-label="Mac 앱">
        <div className="ph-row">
          <h2>Mac 앱</h2>
          <button className="ghost icon" onClick={onClose} aria-label="닫기">
            ×
          </button>
        </div>
        <p className="muted small">
          브라우저 대신 독(Dock)에 두고 쓰는 앱입니다. 기능은 웹과 같고, 웹이 바뀌면 앱도 바로 바뀝니다. Apple Silicon·Intel
          Mac 모두 됩니다(macOS 13 이상).
        </p>

        {release === undefined && <LinesSkeleton lines={2} label="설치 파일 정보를 불러오는 중" />}
        {release === null && <div className="alert error">아직 올라온 설치 파일이 없습니다.</div>}
        {release && (
          <a className="mac-download" href={release.file} download>
            <span>MONOLITH {release.version} 내려받기</span>
            <span className="muted small">
              .dmg · {Math.max(1, Math.round(release.bytes / 1024))} KB ·{' '}
              {new Date(release.publishedAt).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul' })}
            </span>
          </a>
        )}

        <ol className="mac-steps">
          <li>내려받은 파일을 열고, MONOLITH를 「응용 프로그램」 폴더로 끌어 넣습니다.</li>
          <li>
            처음 열 때 「확인되지 않은 개발자」라며 막히면 <b>시스템 설정 → 개인정보 보호 및 보안</b>에서 「그래도
            열기」를 누릅니다. 한 번만 하면 됩니다.
          </li>
          <li>처음 녹음할 때 마이크 사용을 허용합니다. 로그인은 한 번 하면 유지됩니다.</li>
        </ol>
        <p className="muted small">
          창을 닫아도 녹음은 계속되고, 독 아이콘을 누르면 다시 열립니다. 녹음 중에 앱을 종료하면 한 번 묻습니다.
        </p>
      </div>
    </>
  );
}
