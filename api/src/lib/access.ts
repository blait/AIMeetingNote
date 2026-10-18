/**
 * Whether a caller may read a meeting — the one rule both the web API and the MCP
 * server apply, so the two can never disagree about who sees what.
 */
import { teamsOfMeeting } from './ddb';
import type { MeetingItem } from './ddb';

/**
 * True when the meeting is shared with any of `teams`.
 *
 * `teams` must be the caller's live teams plus their personal team; a personal
 * meeting is readable only through `personal-<owner sub>`, which no Cognito group
 * can confer.
 */
export function canRead(meeting: MeetingItem, teams: readonly string[]): boolean {
  const mine = new Set(teams);
  return teamsOfMeeting(meeting).some((t) => mine.has(t));
}
