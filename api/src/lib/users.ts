/**
 * User and team administration via the Cognito Admin API.
 *
 * Teams are Cognito groups prefixed `team-`, so membership rides in the ID
 * token's `cognito:groups` claim and a request needs no extra lookup to know
 * what the caller may read.
 */
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  AdminInitiateAuthCommand,
  AdminListGroupsForUserCommand,
  AdminRemoveUserFromGroupCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  CreateGroupCommand,
  GroupExistsException,
  InvalidPasswordException,
  ListGroupsCommand,
  ListUsersCommand,
  NotAuthorizedException,
  UsernameExistsException,
  UserNotFoundException,
} from '@aws-sdk/client-cognito-identity-provider';
import { randomBytes } from 'node:crypto';
import { ADMIN_GROUP, PERSONAL_TEAM_PREFIX, personalTeam, TEAM_GROUP_PREFIX } from './teams';

const cognito = new CognitoIdentityProviderClient({});
const USER_POOL_ID = process.env.USER_POOL_ID!;

export class UserError extends Error {}

/** The account is gone, disabled, or now belongs to someone else: deny, don't retry. */
export class AccountUnavailable extends Error {}

/** Cognito could not answer. Deny for now, but say so as an outage, not a refusal. */
export class IdentityLookupFailed extends Error {}

export interface ManagedUser {
  username: string;
  email?: string;
  status?: string;
  enabled?: boolean;
  createdAt?: string;
  teams: string[];
  isAdmin: boolean;
}

/** Team ids are used in group names and DynamoDB keys, so keep them boring. */
export function validateTeamId(teamId: string): string {
  const clean = teamId.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(clean)) {
    throw new UserError(
      '팀 ID는 영문 소문자·숫자·하이픈 2~31자여야 합니다 (예: platform-team)',
    );
  }
  // Reserved: the personal-team namespace must stay unreachable from outside.
  if (clean.startsWith(PERSONAL_TEAM_PREFIX)) {
    throw new UserError('personal- 로 시작하는 팀 ID는 예약되어 있습니다');
  }
  return clean;
}

export async function listTeamGroups(): Promise<string[]> {
  const teams: string[] = [];
  let nextToken: string | undefined;
  do {
    const res = await cognito.send(
      new ListGroupsCommand({ UserPoolId: USER_POOL_ID, NextToken: nextToken, Limit: 60 }),
    );
    for (const g of res.Groups ?? []) {
      if (!g.GroupName?.startsWith(TEAM_GROUP_PREFIX)) continue;
      const team = g.GroupName.slice(TEAM_GROUP_PREFIX.length);
      // Never offer a reserved personal-team name as somewhere to share.
      if (team.startsWith(PERSONAL_TEAM_PREFIX)) continue;
      teams.push(team);
    }
    nextToken = res.NextToken;
  } while (nextToken);
  return teams.sort();
}

export async function groupsOf(username: string): Promise<{ teams: string[]; isAdmin: boolean }> {
  const res = await cognito.send(
    new AdminListGroupsForUserCommand({ UserPoolId: USER_POOL_ID, Username: username, Limit: 60 }),
  );
  const names = (res.Groups ?? []).map((g) => g.GroupName!).filter(Boolean);
  return {
    teams: names
      .filter((n) => n.startsWith(TEAM_GROUP_PREFIX))
      .map((n) => n.slice(TEAM_GROUP_PREFIX.length))
      // A personal team belongs to exactly one `sub` and is never a group. Without
      // this filter, a group named `team-personal-<someone else's sub>` granted
      // full read, edit, and delete of that person's private meetings — the API
      // refuses to create such a group, but the AWS console and CLI do not, so the
      // check has to live where group names become teams rather than at creation.
      .filter((t) => !t.startsWith(PERSONAL_TEAM_PREFIX))
      .sort(),
    isAdmin: names.includes(ADMIN_GROUP),
  };
}

/**
 * Who a caller is right now — not as their token or key remembers them.
 *
 * The account must still exist, be enabled, and carry the same `sub`; teams and
 * admin rights are read live. Anything else throws, and nothing falls back.
 *
 * Group membership is baked into the ID token at sign-in, so a token alone would
 * keep a removed member in their old teams for up to eight hours, and a key for
 * months. Two earlier versions got this wrong in opposite directions:
 *
 *  - A 30-second cache left someone removed from a team with full rights, delete
 *    included, for the rest of the window. Reproduced 40 times out of 40 against
 *    the deployed API; it cost a real meeting record. Hence no cache at all.
 *  - When the lookup failed, the old `liveTeams` returned the token's own list on
 *    the theory that a snapshot can only grant less. It can grant more: a deleted
 *    user's lookup fails, so they kept every team their token listed — removed
 *    ones included — and a disabled user's lookup succeeds, so they kept
 *    everything. Hence `AdminGetUser`, and refusal instead of a fallback.
 *
 * The `sub` comparison matters for keys: deleting a user and inviting the same
 * email again creates a new account with a new `sub`, which must not inherit the
 * old one's keys.
 */
export async function liveIdentity(user: {
  sub: string;
  email?: string;
}): Promise<{ teams: string[]; isAdmin: boolean }> {
  const username = user.email ?? user.sub;
  try {
    const got = await cognito.send(
      new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: username }),
    );
    if (!got.Enabled) throw new AccountUnavailable('Account disabled');
    const sub = got.UserAttributes?.find((a) => a.Name === 'sub')?.Value;
    if (sub !== user.sub) throw new AccountUnavailable('Account no longer matches');

    const { teams, isAdmin } = await groupsOf(username);
    // The personal team is implicit and never a Cognito group.
    return { teams: [...teams, personalTeam(user.sub)], isAdmin };
  } catch (err) {
    if (err instanceof AccountUnavailable) throw err;
    if (err instanceof UserNotFoundException) throw new AccountUnavailable('Account not found');
    throw new IdentityLookupFailed((err as Error).message);
  }
}

export async function listUsers(): Promise<ManagedUser[]> {
  const users: ManagedUser[] = [];
  let paginationToken: string | undefined;

  do {
    const res = await cognito.send(
      new ListUsersCommand({ UserPoolId: USER_POOL_ID, PaginationToken: paginationToken, Limit: 60 }),
    );
    for (const u of res.Users ?? []) {
      if (!u.Username) continue;
      const { teams, isAdmin } = await groupsOf(u.Username);
      users.push({
        username: u.Username,
        email: u.Attributes?.find((a) => a.Name === 'email')?.Value,
        status: u.UserStatus,
        enabled: u.Enabled,
        createdAt: u.UserCreateDate?.toISOString(),
        teams,
        isAdmin,
      });
    }
    paginationToken = res.PaginationToken;
  } while (paginationToken);

  return users.sort((a, b) => (a.email ?? '').localeCompare(b.email ?? ''));
}

/**
 * Creates a team for a member and makes them its first member.
 *
 * Unlike `ensureTeamGroup`, an existing name is an error, not a no-op: anyone may
 * call this, and joining an existing team this way would hand them everything it
 * holds. CreateGroup is the check, so two people racing for one name cannot both
 * get it. The caller must also have ruled out names that were used before (see
 * `teamNameUsed`), since a deleted team's meetings keep its id.
 */
export async function createTeam(teamId: string, username: string): Promise<string> {
  const clean = validateTeamId(teamId);
  try {
    await cognito.send(
      new CreateGroupCommand({
        UserPoolId: USER_POOL_ID,
        GroupName: `${TEAM_GROUP_PREFIX}${clean}`,
        Description: `Team ${clean}`,
      }),
    );
  } catch (err) {
    if (err instanceof GroupExistsException) {
      throw new UserError('이미 있는 팀 이름입니다. 다른 이름을 골라 주세요');
    }
    throw err;
  }
  try {
    await cognito.send(
      new AdminAddUserToGroupCommand({
        UserPoolId: USER_POOL_ID,
        Username: username,
        GroupName: `${TEAM_GROUP_PREFIX}${clean}`,
      }),
    );
  } catch (err) {
    // Not rolled back: that would need DeleteGroup, which would let this role
    // delete any group, admins included. The empty team is harmless and an admin
    // can add the creator to it.
    console.error(`Team ${clean} created but ${username} could not be added: ${(err as Error).message}`);
    throw new UserError('팀은 만들었지만 팀원으로 넣지 못했습니다. 관리자에게 이 팀에 추가해 달라고 해 주세요');
  }
  return clean;
}

/** Creates the group if it is missing, so inviting into a new team just works. */
export async function ensureTeamGroup(teamId: string): Promise<void> {
  try {
    await cognito.send(
      new CreateGroupCommand({
        UserPoolId: USER_POOL_ID,
        GroupName: `${TEAM_GROUP_PREFIX}${teamId}`,
        Description: `Team ${teamId}`,
      }),
    );
  } catch (err) {
    // Already there is the normal case on every invite after the first.
    if (!(err instanceof GroupExistsException)) throw err;
  }
}

/**
 * Generates a temporary password the admin passes on out-of-band.
 *
 * Satisfies the pool policy (12+, upper, lower, digit, symbol) and avoids
 * ambiguous characters, since this gets read aloud or retyped from a chat message.
 */
function temporaryPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O
  const lower = 'abcdefghijkmnpqrstuvwxyz'; // no l or o
  const digits = '23456789'; // no 0 or 1
  const symbols = '!@#$%^&*';
  const all = upper + lower + digits + symbols;

  const pick = (set: string, n: number) =>
    Array.from(randomBytes(n), (b) => set[b % set.length]).join('');

  // One of each class first, so the policy is met regardless of the shuffle.
  const required = pick(upper, 2) + pick(lower, 2) + pick(digits, 2) + pick(symbols, 2);
  const filler = pick(all, 8);

  // Fisher-Yates with random bytes, so class positions are not predictable.
  const chars = (required + filler).split('');
  const noise = randomBytes(chars.length);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = noise[i]! % (i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

/**
 * Invites a user without relying on email.
 *
 * Cognito's own invitation mail proved undeliverable here: its built-in sender is
 * dropped by Gmail, and sending through SES from a naver.com address fails DKIM
 * because that domain's DNS is not ours to configure — SES reported delivery while
 * Gmail filtered it. So the temporary password is returned to the admin, who
 * passes it on through a channel that actually works.
 *
 * The password is shown once and never stored: it lives only in this response.
 */
export async function inviteUser(args: {
  email: string;
  teamId: string;
  asAdmin?: boolean;
}): Promise<ManagedUser & { temporaryPassword: string }> {
  const email = args.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new UserError('올바른 이메일 주소가 아닙니다');
  }
  const teamId = validateTeamId(args.teamId);
  await ensureTeamGroup(teamId);

  const tempPassword = temporaryPassword();

  try {
    await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: email,
        TemporaryPassword: tempPassword,
        UserAttributes: [
          { Name: 'email', Value: email },
          // Marked verified because an admin vouched for the address; without
          // this the user is forced through a second confirmation step.
          { Name: 'email_verified', Value: 'true' },
        ],
        // SUPPRESS: no mail is sent, because none of it arrives. The admin
        // delivers the password instead.
        MessageAction: 'SUPPRESS',
      }),
    );
  } catch (err) {
    if (err instanceof UsernameExistsException) {
      throw new UserError('이미 등록된 이메일입니다');
    }
    throw err;
  }

  await cognito.send(
    new AdminAddUserToGroupCommand({
      UserPoolId: USER_POOL_ID,
      Username: email,
      GroupName: `${TEAM_GROUP_PREFIX}${teamId}`,
    }),
  );

  if (args.asAdmin) await addToAdmins(email);

  const { teams, isAdmin } = await groupsOf(email);
  return {
    username: email,
    email,
    status: 'FORCE_CHANGE_PASSWORD',
    enabled: true,
    teams,
    isAdmin,
    temporaryPassword: tempPassword,
  };
}

/**
 * Issues a fresh temporary password for a user who never signed in, or whose
 * seven-day window lapsed.
 */
export async function resetTemporaryPassword(username: string): Promise<string> {
  const tempPassword = temporaryPassword();
  await cognito.send(
    new AdminSetUserPasswordCommand({
      UserPoolId: USER_POOL_ID,
      Username: username,
      Password: tempPassword,
      // Temporary on purpose: the user must choose their own on first login.
      Permanent: false,
    }),
  );
  return tempPassword;
}

export async function addToTeam(username: string, teamId: string): Promise<void> {
  const clean = validateTeamId(teamId);
  await ensureTeamGroup(clean);
  await cognito.send(
    new AdminAddUserToGroupCommand({
      UserPoolId: USER_POOL_ID,
      Username: username,
      GroupName: `${TEAM_GROUP_PREFIX}${clean}`,
    }),
  );
}

export async function removeFromTeam(username: string, teamId: string): Promise<void> {
  await cognito.send(
    new AdminRemoveUserFromGroupCommand({
      UserPoolId: USER_POOL_ID,
      Username: username,
      GroupName: `${TEAM_GROUP_PREFIX}${validateTeamId(teamId)}`,
    }),
  );
}

export async function addToAdmins(username: string): Promise<void> {
  try {
    await cognito.send(
      new CreateGroupCommand({
        UserPoolId: USER_POOL_ID,
        GroupName: ADMIN_GROUP,
        Description: 'Can manage users and teams',
      }),
    );
  } catch (err) {
    if (!(err instanceof GroupExistsException)) throw err;
  }
  await cognito.send(
    new AdminAddUserToGroupCommand({
      UserPoolId: USER_POOL_ID,
      Username: username,
      GroupName: ADMIN_GROUP,
    }),
  );
}

export async function removeFromAdmins(username: string): Promise<void> {
  await cognito.send(
    new AdminRemoveUserFromGroupCommand({
      UserPoolId: USER_POOL_ID,
      Username: username,
      GroupName: ADMIN_GROUP,
    }),
  );
}

/** Deletes the account and returns the `sub` it had, so its keys can go with it. */
export async function deleteUser(username: string): Promise<string | undefined> {
  const got = await cognito.send(
    new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: username }),
  );
  await cognito.send(
    new AdminDeleteUserCommand({ UserPoolId: USER_POOL_ID, Username: username }),
  );
  return got.UserAttributes?.find((a) => a.Name === 'sub')?.Value;
}

/**
 * Proof of knowledge: throws unless `password` is the account's current one.
 *
 * Shared by the password change and key creation, which both have to resist a
 * stolen ID token — on its own a token would be enough to lock the owner out, or
 * to mint a key that outlives the token by a year.
 */
export async function verifyOwnPassword(username: string, password: string): Promise<void> {
  if (!password) throw new UserError('현재 비밀번호를 입력해 주세요');
  try {
    const auth = await cognito.send(
      new AdminInitiateAuthCommand({
        UserPoolId: USER_POOL_ID,
        ClientId: process.env.USER_POOL_CLIENT_ID_FOR_AUTH!,
        AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
        AuthParameters: { USERNAME: username, PASSWORD: password },
      }),
    );
    // A user still on a temporary password lands here, which is fine: knowing it
    // is the proof. Any other challenge means more is required than we can check.
    if (auth.ChallengeName && auth.ChallengeName !== 'NEW_PASSWORD_REQUIRED') {
      throw new UserError(`추가 인증이 필요합니다 (${auth.ChallengeName})`);
    }
  } catch (err) {
    if (err instanceof NotAuthorizedException) {
      throw new UserError('현재 비밀번호가 올바르지 않습니다');
    }
    throw err;
  }
}

/**
 * Changes a signed-in user's own password.
 *
 * Cognito's self-service ChangePassword requires the
 * `aws.cognito.signin.user.admin` scope on the access token, which this app
 * deliberately does not request — that scope also permits self-deletion and
 * attribute edits, widening what a leaked token could do. So the change runs
 * server-side instead, and the current password is verified first rather than
 * taken on trust: without that check, a stolen ID token would be enough to lock
 * the real owner out.
 */
export async function changeOwnPassword(args: {
  username: string;
  currentPassword: string;
  newPassword: string;
}): Promise<void> {
  if (!args.currentPassword || !args.newPassword) {
    throw new UserError('현재 비밀번호와 새 비밀번호를 모두 입력해 주세요');
  }
  if (args.currentPassword === args.newPassword) {
    throw new UserError('새 비밀번호가 현재 비밀번호와 같습니다');
  }

  // The caller must know the existing password; setting a new one permanently
  // below also resolves a pending temporary-password challenge.
  await verifyOwnPassword(args.username, args.currentPassword);

  try {
    await cognito.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: USER_POOL_ID,
        Username: args.username,
        Password: args.newPassword,
        // Permanent, or the user would be forced to change it again next login.
        Permanent: true,
      }),
    );
  } catch (err) {
    if (err instanceof InvalidPasswordException) {
      throw new UserError(
        '비밀번호는 12자 이상이며 대문자·소문자·숫자·기호를 모두 포함해야 합니다',
      );
    }
    throw err;
  }
}
