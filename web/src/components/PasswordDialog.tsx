/**
 * Self-service password change.
 *
 * Cognito's hosted UI only forces a change on first login, so without this a user
 * had no way to change their password afterwards.
 */
import { useState } from 'react';
import { api } from '../api';

interface Props {
  onClose: () => void;
}

/** Mirrors the user pool policy, so the requirement is visible before submitting. */
const RULES: Array<{ label: string; test: (s: string) => boolean }> = [
  { label: '12자 이상', test: (s) => s.length >= 12 },
  { label: '대문자', test: (s) => /[A-Z]/.test(s) },
  { label: '소문자', test: (s) => /[a-z]/.test(s) },
  { label: '숫자', test: (s) => /\d/.test(s) },
  { label: '기호', test: (s) => /[^A-Za-z0-9]/.test(s) },
];

export function PasswordDialog({ onClose }: Props) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState(false);

  const unmet = RULES.filter((r) => !r.test(next));
  const mismatch = confirm.length > 0 && next !== confirm;
  const ready = current.length > 0 && unmet.length === 0 && next === confirm && !busy;

  function submit() {
    setBusy(true);
    setError(undefined);
    void api
      .changePassword(current, next)
      .then(() => {
        setDone(true);
        // The existing session stays valid, so there is nothing to sign out of;
        // just confirm and let the user carry on.
        setCurrent('');
        setNext('');
        setConfirm('');
      })
      .catch((err) => setError((err as Error).message))
      .finally(() => setBusy(false));
  }

  return (
    <>
      <div className="modal-backdrop" onClick={onClose} />
      <div className="modal" role="dialog" aria-label="비밀번호 변경">
        <div className="ph-row">
          <h2>비밀번호 변경</h2>
          <button className="ghost icon" onClick={onClose} aria-label="닫기">
            ✕
          </button>
        </div>

        {done ? (
          <>
            <p className="pw-done">비밀번호가 변경되었습니다.</p>
            <p className="muted small">
              지금 로그인된 상태는 그대로 유지됩니다. 다음 로그인부터 새 비밀번호를 쓰세요.
            </p>
            <div className="cf-actions">
              <button className="primary" onClick={onClose}>
                확인
              </button>
            </div>
          </>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (ready) submit();
            }}
          >
            {error && <div className="alert error">{error}</div>}

            <label>
              <span>현재 비밀번호</span>
              <input
                type="password"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
                autoComplete="current-password"
                autoFocus
              />
            </label>
            <label>
              <span>새 비밀번호</span>
              <input
                type="password"
                value={next}
                onChange={(e) => setNext(e.target.value)}
                autoComplete="new-password"
              />
            </label>
            <label>
              <span>새 비밀번호 확인</span>
              <input
                type="password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete="new-password"
              />
            </label>

            {/* Requirements shown live, so a rejection is never a surprise. */}
            <div className="pw-rules">
              {RULES.map((r) => (
                <span key={r.label} className={r.test(next) ? 'met' : ''}>
                  {r.test(next) ? '✓' : '·'} {r.label}
                </span>
              ))}
            </div>
            {mismatch && <p className="pw-error">새 비밀번호가 서로 다릅니다.</p>}

            <div className="cf-actions">
              <button className="primary" type="submit" disabled={!ready}>
                {busy ? '변경 중…' : '변경'}
              </button>
              <button className="ghost" type="button" onClick={onClose}>
                취소
              </button>
            </div>
          </form>
        )}
      </div>
    </>
  );
}
