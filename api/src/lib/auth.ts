/**
 * Verifies the caller's Cognito ID token and derives their teams.
 *
 * The token arrives in `X-Id-Token`, not `Authorization`. That is forced on us:
 * CloudFront OAC with `SigningBehavior: always` signs every origin request and
 * overwrites the viewer's `Authorization` header, so a conventional
 * `Authorization: Bearer` would never reach this function. The `no-override`
 * alternative stops CloudFront signing altogether, which an AWS_IAM function
 * URL then rejects with 403 — so a custom header is the only workable route.
 *
 * Teams are Cognito groups. Group membership rides along in the `cognito:groups`
 * claim, so a request needs no extra lookup to know what the caller may read.
 */
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { userPoolClientId } from './runtime-config';
import { ADMIN_GROUP, PERSONAL_TEAM_PREFIX, personalTeam, TEAM_GROUP_PREFIX } from './teams';

export { ADMIN_GROUP, PERSONAL_TEAM_PREFIX, personalTeam, TEAM_GROUP_PREFIX };

type Verifier = ReturnType<typeof CognitoJwtVerifier.create>;

/**
 * Held at module scope so the cached JWKS survives across invocations. Built
 * lazily because the client id comes from Parameter Store — see runtime-config
 * for why it cannot be an environment variable.
 */
let verifierPromise: Promise<Verifier> | undefined;

function getVerifier(): Promise<Verifier> {
  verifierPromise ??= (async () =>
    CognitoJwtVerifier.create({
      userPoolId: process.env.USER_POOL_ID!,
      tokenUse: 'id',
      clientId: await userPoolClientId(),
    }))();
  return verifierPromise;
}

export interface Caller {
  /** Cognito `sub` — the stable per-user identifier. */
  sub: string;
  email?: string;
  /**
   * The caller's teams. Never empty.
   *
   * `authenticate()` fills this from the token's `cognito:groups` claim, a
   * snapshot from sign-in: a team added since is absent and a team removed since
   * is still listed. The router replaces it with the live answer from
   * `liveIdentity()` before any route runs, so routes only ever see current teams.
   */
  teams: string[];
  /** Where new meetings land. */
  primaryTeam: string;
  isAdmin: boolean;
}

export class Unauthorized extends Error {}
export class Forbidden extends Error {}

export async function authenticate(
  headers: Record<string, string | undefined>,
): Promise<Caller> {
  // Function URL event headers are lower-cased, but be tolerant.
  const token = headers['x-id-token'] ?? headers['X-Id-Token'];
  if (!token) throw new Unauthorized('Missing X-Id-Token header');

  let payload: Awaited<ReturnType<Verifier['verify']>>;
  try {
    payload = await (await getVerifier()).verify(token);
  } catch (err) {
    throw new Unauthorized(`Invalid ID token: ${(err as Error).message}`);
  }

  const groups = Array.isArray(payload['cognito:groups'])
    ? (payload['cognito:groups'] as string[])
    : [];

  const teamGroups = groups
    .filter((g) => g.startsWith(TEAM_GROUP_PREFIX))
    .map((g) => g.slice(TEAM_GROUP_PREFIX.length))
    .filter(Boolean)
    // No group can confer a personal team — see PERSONAL_TEAM_PREFIX. Filtered on
    // this path too, not only in `groupsOf`, so the token snapshot cannot be the
    // way in either.
    .filter((t) => !t.startsWith(PERSONAL_TEAM_PREFIX))
    .sort();

  // The personal team is always readable, so a user never loses access to their
  // own recordings by being added to or removed from a team.
  const teams = [...teamGroups, personalTeam(payload.sub)];

  return {
    sub: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    teams,
    // Meetings default into the shared team when there is one.
    primaryTeam: teamGroups[0] ?? personalTeam(payload.sub),
    isAdmin: groups.includes(ADMIN_GROUP),
  };
}

/** Guards the user-management routes. */
export function requireAdmin(caller: Caller): void {
  if (!caller.isAdmin) throw new Forbidden('Administrator access required');
}

