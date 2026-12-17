/**
 * Sharing scopes — a team, or 나만 보기 — and the colours they are shown in.
 *
 * A scope is what decides who can read a meeting, so the list marks every meeting
 * with it: a coloured bar down the left edge, and a label per scope. The colours
 * are the user's own, saved with their account so every device agrees.
 */
import type { MeetingSummary } from './api';

/** Scope id for 나만 보기. Each user's private team id differs; the scope does not. */
export const PERSONAL_SCOPE = 'personal';

/**
 * Picked to stay distinct from each other on the dark background, most distinct
 * first. 나만 보기 keeps the amber it has always had, so amber and yellow are left
 * out, and red, which reads as the failure badge.
 */
const PALETTE = ['#5b95ff', '#46b95a', '#c678dd', '#56b6c2', '#f06292', '#a1887f', '#8a9bff', '#98c379', '#4dd0b1', '#ff8f5a'];
const PERSONAL_DEFAULT = '#d9a13a';

/** The scopes a meeting reaches: 나만 보기 when private, otherwise its teams. */
export function scopesOf(meeting: Pick<MeetingSummary, 'teams' | 'teamId'>): string[] {
  const all = meeting.teams?.length ? meeting.teams : meeting.teamId ? [meeting.teamId] : [];
  // Private and shared are mutually exclusive; the scope picker enforces it.
  if (all.some((t) => t.startsWith('personal-'))) return [PERSONAL_SCOPE];
  return [...new Set(all)];
}

export function scopeLabel(scope: string): string {
  return scope === PERSONAL_SCOPE ? '나만 보기' : scope;
}

/**
 * Every scope worth offering, in a stable order: the user's own teams, then teams
 * that only appear on meetings shared with them, then 나만 보기.
 */
export function knownScopes(ownTeams: string[], meetings: MeetingSummary[]): string[] {
  const seen = new Set(meetings.flatMap(scopesOf));
  const others = [...seen].filter((s) => s !== PERSONAL_SCOPE && !ownTeams.includes(s)).sort();
  return [...ownTeams, ...others, PERSONAL_SCOPE];
}

/**
 * A colour for every scope: the saved one where there is one, otherwise the next
 * palette colour not already taken, so two scopes never share one by default.
 */
export function resolveColors(scopes: string[], saved: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const taken = new Set(Object.values(saved).map((c) => c.toLowerCase()));
  let next = 0;
  for (const scope of scopes) {
    if (saved[scope]) {
      out[scope] = saved[scope];
      continue;
    }
    if (scope === PERSONAL_SCOPE) {
      out[scope] = PERSONAL_DEFAULT;
      continue;
    }
    let color = PALETTE[next % PALETTE.length]!;
    for (let tries = 0; taken.has(color) && tries < PALETTE.length; tries++) {
      next++;
      color = PALETTE[next % PALETTE.length]!;
    }
    next++;
    taken.add(color);
    out[scope] = color;
  }
  return out;
}

/** `#rrggbb` at the given opacity, for tinting a box in its scope's colour. */
export function tint(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  if (!/^#[0-9a-f]{6}$/i.test(hex) || Number.isNaN(n)) return `rgba(91, 149, 255, ${alpha})`;
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/**
 * CSS custom properties that colour a calendar box by its first scope: the border,
 * and the fill at rest, on hover and when selected.
 */
export function scopeBoxStyle(scopes: string[], colors: Record<string, string>): Record<string, string> {
  const color = colors[scopes[0] ?? ''] ?? '#5b95ff';
  return {
    '--scope': color,
    '--scope-bg': tint(color, 0.18),
    '--scope-bg-hover': tint(color, 0.3),
    '--scope-bg-sel': tint(color, 0.42),
  };
}
