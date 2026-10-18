/**
 * Team naming, with no dependencies.
 *
 * Kept apart from `auth.ts` because importing that module builds a JWT verifier and
 * an SSM client. The MCP server authenticates with keys, not tokens, and should not
 * carry either just to know what a team id looks like.
 */

/** Groups with this prefix are teams; anything else is a role. */
export const TEAM_GROUP_PREFIX = 'team-';

/**
 * Reserved namespace for per-user private teams.
 *
 * A team id starting with this is derived from a Cognito `sub` and must never be
 * satisfiable by group membership: `sub`s appear in API responses, so anyone able
 * to create a group could otherwise name it `team-personal-<sub>`, join it, and
 * read that user's "나만 보기" meetings.
 */
export const PERSONAL_TEAM_PREFIX = 'personal-';

/** Membership of this group unlocks the user-management routes. */
export const ADMIN_GROUP = 'admins';

/**
 * A user in no team still needs somewhere to put their meetings, so they get a
 * private team keyed by their own `sub`. Nobody else can ever be in it, which
 * makes "not shared" the default rather than something to remember to configure.
 */
export function personalTeam(sub: string): string {
  return `${PERSONAL_TEAM_PREFIX}${sub}`;
}
