/**
 * The sign-in screen: sign in, the new password an invited user sets on their first
 * sign-in, and a forgotten password reset with a code sent by email.
 *
 * Accounts are made by invitation only, so there is no sign-up. Fields are the
 * app's own (16px on touch screens, so an iPhone does not zoom in), and carry the
 * autocomplete hints that let the phone's password manager fill and save them.
 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { confirmResetPassword, confirmSignIn, resetPassword, signIn } from 'aws-amplify/auth';
import { keepSignedIn, setKeepSignedIn, useAuth } from '../auth';

type Step = 'signIn' | 'newPassword' | 'forgot' | 'reset';

/** The user pool's password policy (infra: passwordPolicy), checked before sending. */
const RULES: Array<[label: string, ok: (p: string) => boolean]> = [
  ['12자 이상', (p) => p.length >= 12],
  ['영문 소문자', (p) => /[a-z]/.test(p)],
  ['영문 대문자', (p) => /[A-Z]/.test(p)],
  ['숫자', (p) => /\d/.test(p)],
  ['특수문자', (p) => /[^A-Za-z0-9\s]/.test(p)],
];

/** What went wrong, in words a person can act on. Cognito's own messages are English and terse. */
function explain(err: unknown): string {
  const name = (err as { name?: string }).name ?? '';
  const message = (err as { message?: string }).message ?? '';
  if (/cannot be reset in the current state/i.test(message))
    return '아직 첫 로그인을 하지 않은 계정입니다. 초대 메일의 임시 비밀번호로 먼저 로그인해 주세요.';
  if (/temporary password has expired/i.test(message))
    return '임시 비밀번호가 만료됐습니다. 초대한 사람에게 다시 초대해 달라고 해 주세요.';
  if (/attempts exceeded/i.test(message)) return '시도가 너무 많았습니다. 잠시 후 다시 해 주세요.';
  switch (name) {
    case 'NotAuthorizedException':
    case 'UserNotFoundException':
      return '이메일 또는 비밀번호가 맞지 않습니다.';
    case 'InvalidPasswordException':
      return '비밀번호 규칙에 맞지 않습니다. 12자 이상으로, 영문 대·소문자와 숫자, 특수문자를 하나 이상씩 넣어 주세요.';
    case 'CodeMismatchException':
      return '코드가 맞지 않습니다. 메일로 받은 코드를 다시 확인해 주세요.';
    case 'ExpiredCodeException':
      return '코드가 만료됐습니다. 코드를 다시 받아 주세요.';
    case 'LimitExceededException':
    case 'TooManyRequestsException':
    case 'TooManyFailedAttemptsException':
      return '시도가 너무 많았습니다. 잠시 후 다시 해 주세요.';
    case 'NetworkError':
      return '서버에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.';
    case 'EmptySignInUsername':
    case 'EmptySignInPassword':
    case 'EmptyResetPasswordUsername':
      return '이메일과 비밀번호를 입력해 주세요.';
    default:
      return `처리하지 못했습니다. 잠시 후 다시 해 주세요. (${name || message})`;
  }
}

export function SignIn() {
  const { signedIn } = useAuth();
  const [step, setStep] = useState<Step>('signIn');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [code, setCode] = useState('');
  const [show, setShow] = useState(false);
  const [keep, setKeep] = useState(keepSignedIn);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const username = email.trim();
  const go = (s: Step, note?: string) => {
    setStep(s);
    setError(undefined);
    setNotice(note);
    setShow(false);
  };

  /** Runs one step; a thrown error becomes the message under the form. */
  async function run(e: FormEvent, fn: () => Promise<void>) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await fn();
    } catch (err) {
      // Already signed in (another tab, a stale session): nothing to do but go in.
      if ((err as { name?: string }).name === 'UserAlreadyAuthenticatedException') signedIn();
      else setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  /** After a sign-in call: in, or the step Cognito asks for next. */
  function proceed(nextStep: { signInStep: string }) {
    if (nextStep.signInStep === 'DONE') return signedIn();
    if (nextStep.signInStep === 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED')
      return go('newPassword', '처음 로그인하셨습니다. 앞으로 쓸 비밀번호를 정해 주세요.');
    if (nextStep.signInStep === 'RESET_PASSWORD')
      return go('forgot', '비밀번호를 다시 정해야 하는 계정입니다. 메일로 코드를 받아 새 비밀번호를 정해 주세요.');
    setError('이 계정은 추가 인증이 필요한데, 이 화면은 아직 지원하지 않습니다. 관리자에게 문의해 주세요.');
  }

  const newPasswordOk = RULES.every(([, ok]) => ok(next)) && next === again;
  const newPasswordFields = (
    <>
      <label>
        새 비밀번호
        <input type={show ? 'text' : 'password'} name="new-password" autoComplete="new-password" required value={next} onChange={(e) => setNext(e.target.value)} />
      </label>
      <ul className="signin-rules" aria-label="비밀번호 규칙">
        {RULES.map(([label, ok]) => (
          <li key={label} className={ok(next) ? 'ok' : ''}>
            {ok(next) ? '✓' : '·'} {label}
          </li>
        ))}
      </ul>
      <label>
        새 비밀번호 확인
        <input type={show ? 'text' : 'password'} name="confirm-password" autoComplete="new-password" required value={again} onChange={(e) => setAgain(e.target.value)} />
      </label>
      {again && next !== again && <p className="signin-hint">두 비밀번호가 다릅니다.</p>}
      <label className="signin-check">
        <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> 비밀번호 보기
      </label>
    </>
  );

  return (
    <div className="center landing signin">
      <img className="logo big" src="/monolith.svg" alt="" />
      <h1 className="wordmark">MONOLITH</h1>

      {step === 'signIn' && (
        <form
          className="signin-card"
          onSubmit={(e) =>
            run(e, async () => {
              setKeepSignedIn(keep); // before signing in: it decides where the tokens are kept
              proceed((await signIn({ username, password })).nextStep);
            })
          }
        >
          <h2>로그인</h2>
          {notice && <p className="signin-notice">{notice}</p>}
          <label>
            이메일
            <input type="email" name="username" autoComplete="username" inputMode="email" autoCapitalize="none" spellCheck={false} required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label>
            비밀번호
            <input type={show ? 'text' : 'password'} name="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <div className="signin-checks">
            <label className="signin-check">
              <input type="checkbox" name="keep" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> 로그인 유지
            </label>
            <label className="signin-check">
              <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> 비밀번호 보기
            </label>
          </div>
          <p className="signin-hint keep">
            {keep ? '다음에 열면 자동으로 로그인됩니다(30일).' : '이 창을 닫으면 로그아웃됩니다. 함께 쓰는 컴퓨터라면 꺼 두세요.'}
          </p>
          {error && <p className="signin-error" role="alert">{error}</p>}
          <button className="primary big" type="submit" disabled={busy}>
            {busy ? '로그인 중…' : '로그인'}
          </button>
          <button type="button" className="linklike" onClick={() => go('forgot')}>
            비밀번호를 잊으셨나요?
          </button>
        </form>
      )}

      {step === 'newPassword' && (
        <form
          className="signin-card"
          onSubmit={(e) =>
            run(e, async () => {
              if (!newPasswordOk) throw Object.assign(new Error(), { name: 'InvalidPasswordException' });
              proceed((await confirmSignIn({ challengeResponse: next })).nextStep);
            })
          }
        >
          <h2>비밀번호 정하기</h2>
          {notice && <p className="signin-notice">{notice}</p>}
          {/* For the password manager: which account this new password belongs to. */}
          <input type="email" name="username" autoComplete="username" value={username} readOnly hidden />
          {newPasswordFields}
          {error && <p className="signin-error" role="alert">{error}</p>}
          <button className="primary big" type="submit" disabled={busy || !newPasswordOk}>
            {busy ? '저장 중…' : '비밀번호 정하고 시작하기'}
          </button>
          <button type="button" className="linklike" onClick={() => go('signIn')}>
            처음으로
          </button>
        </form>
      )}

      {step === 'forgot' && (
        <form
          className="signin-card"
          onSubmit={(e) =>
            run(e, async () => {
              const out = await resetPassword({ username });
              const to = out.nextStep.codeDeliveryDetails?.destination;
              go('reset', `${to ? `${to}로 ` : '메일로 '}코드를 보냈습니다. 메일이 안 보이면 스팸함도 확인해 주세요.`);
              // Cognito answers the same for an account that cannot be reset yet (invited,
              // never signed in), so the hint has to cover it.
            })
          }
        >
          <h2>비밀번호 재설정</h2>
          <p className="signin-notice">{notice ?? '가입한 이메일로 재설정 코드를 보내 드립니다.'}</p>
          <label>
            이메일
            <input type="email" name="username" autoComplete="username" inputMode="email" autoCapitalize="none" spellCheck={false} required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          {error && <p className="signin-error" role="alert">{error}</p>}
          <button className="primary big" type="submit" disabled={busy}>
            {busy ? '보내는 중…' : '코드 받기'}
          </button>
          <button type="button" className="linklike" onClick={() => go('signIn')}>
            로그인으로 돌아가기
          </button>
        </form>
      )}

      {step === 'reset' && (
        <form
          className="signin-card"
          onSubmit={(e) =>
            run(e, async () => {
              if (!newPasswordOk) throw Object.assign(new Error(), { name: 'InvalidPasswordException' });
              await confirmResetPassword({ username, confirmationCode: code.trim(), newPassword: next });
              proceed((await signIn({ username, password: next })).nextStep);
            })
          }
        >
          <h2>새 비밀번호 정하기</h2>
          {notice && <p className="signin-notice">{notice}</p>}
          <p className="signin-notice muted">
            초대만 받고 아직 로그인하지 않은 계정에는 코드가 가지 않습니다. 그럴 땐 초대 메일의 임시 비밀번호로
            로그인하세요.
          </p>
          <input type="email" name="username" autoComplete="username" value={username} readOnly hidden />
          <label>
            메일로 받은 코드
            <input name="code" autoComplete="one-time-code" inputMode="numeric" required value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          {newPasswordFields}
          {error && <p className="signin-error" role="alert">{error}</p>}
          <button className="primary big" type="submit" disabled={busy || !newPasswordOk || !code.trim()}>
            {busy ? '저장 중…' : '비밀번호 바꾸고 로그인'}
          </button>
          <button type="button" className="linklike" onClick={() => go('forgot')}>
            코드 다시 받기
          </button>
        </form>
      )}

      <p className="muted small">계정은 초대로만 만들어집니다. 초대 메일의 임시 비밀번호로 처음 로그인하세요.</p>
    </div>
  );
}
