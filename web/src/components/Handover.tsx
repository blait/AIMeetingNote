/**
 * The new account's sign-in details, to pass on by hand.
 *
 * Shared by user management and the invite panel. Email delivery never worked
 * here (see lib/users.ts), so whoever creates the account hands this over.
 */
export function Handover({
  email,
  password,
  onClose,
}: {
  email: string;
  password: string;
  onClose: () => void;
}) {
  return (
    <div className="handover">
      <strong>계정이 만들어졌습니다. 아래 정보를 본인에게 전달하세요.</strong>
      <p className="muted small">
        임시 비밀번호는 저장되지 않으므로 이 창을 닫으면 다시 볼 수 없습니다. 첫 로그인 때
        본인이 새 비밀번호를 정하게 됩니다. 7일 안에 로그인해야 합니다.
      </p>
      <div className="ho-row">
        <span className="ho-label">주소</span>
        <code>{window.location.origin}</code>
      </div>
      <div className="ho-row">
        <span className="ho-label">아이디</span>
        <code>{email}</code>
      </div>
      <div className="ho-row">
        <span className="ho-label">임시 비밀번호</span>
        <code className="ho-secret">{password}</code>
      </div>
      <div className="cf-actions">
        <button
          className="primary small"
          onClick={() =>
            void navigator.clipboard.writeText(
              [
                '미팅 노트에 초대되었습니다.',
                '',
                `주소: ${window.location.origin}`,
                `아이디: ${email}`,
                `임시 비밀번호: ${password}`,
                '',
                '첫 로그인 시 새 비밀번호를 정하게 됩니다. 7일 안에 로그인해 주세요.',
              ].join('\n'),
            )
          }
        >
          안내문 전체 복사
        </button>
        <button className="ghost small" onClick={onClose}>
          닫기
        </button>
      </div>
    </div>
  );
}
