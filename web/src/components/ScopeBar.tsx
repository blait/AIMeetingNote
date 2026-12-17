/**
 * One band per sharing scope, top to bottom, in each scope's colour — the edge of
 * every meeting in the list and the calendar, so who can read it reads the same
 * everywhere.
 */
export function ScopeBar({
  scopes,
  colors,
  className = '',
}: {
  scopes: string[];
  colors: Record<string, string>;
  className?: string;
}) {
  return (
    <span className={`scope-bar ${className}`} aria-hidden>
      {scopes.map((s) => (
        <i key={s} style={{ background: colors[s] }} />
      ))}
    </span>
  );
}
