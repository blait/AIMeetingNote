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
} from '@aws-sdk/client-cognito-identity-provider';
import { ADMIN_GROUP, TEAM_GROUP_PREFIX } from './auth';

const cognito = new CognitoIdentityProviderClient({});
const USER_POOL_ID = process.env.USER_POOL_ID!;

export class UserError extends Error {}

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
  if (clean.startsWith('personal-')) throw new UserError('personal- 로 시작하는 팀 ID는 예약되어 있습니다');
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
      if (g.GroupName?.startsWith(TEAM_GROUP_PREFIX)) {
        teams.push(g.GroupName.slice(TEAM_GROUP_PREFIX.length));
      }
    }
    nextToken = res.NextToken;
  } while (nextToken);
  return teams.sort();
}

async function groupsOf(username: string): Promise<{ teams: string[]; isAdmin: boolean }> {
  const res = await cognito.send(
    new AdminListGroupsForUserCommand({ UserPoolId: USER_POOL_ID, Username: username, Limit: 60 }),
  );
  const names = (res.Groups ?? []).map((g) => g.GroupName!).filter(Boolean);
  return {
    teams: names
      .filter((n) => n.startsWith(TEAM_GROUP_PREFIX))
      .map((n) => n.slice(TEAM_GROUP_PREFIX.length))
      .sort(),
    isAdmin: names.includes(ADMIN_GROUP),
  };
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
 * Invites a user.
 *
 * Cognito emails the temporary password itself, so no mail infrastructure is
 * needed here. The default sender is capped around 50 messages a day, which is
 * ample for invitations but not for bulk mail.
 */
export async function inviteUser(args: {
  email: string;
  teamId: string;
  asAdmin?: boolean;
}): Promise<ManagedUser> {
  const email = args.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new UserError('올바른 이메일 주소가 아닙니다');
  }
  const teamId = validateTeamId(args.teamId);
  await ensureTeamGroup(teamId);

  try {
    await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: email,
        UserAttributes: [
          { Name: 'email', Value: email },
          // Marked verified because an admin vouched for the address; without
          // this the user is forced through a second confirmation step.
          { Name: 'email_verified', Value: 'true' },
        ],
        DesiredDeliveryMediums: ['EMAIL'],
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
  return { username: email, email, status: 'FORCE_CHANGE_PASSWORD', enabled: true, teams, isAdmin };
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

export async function deleteUser(username: string): Promise<void> {
  await cognito.send(
    new AdminDeleteUserCommand({ UserPoolId: USER_POOL_ID, Username: username }),
  );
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

  // Proof of knowledge: the caller must know the existing password.
  try {
    const auth = await cognito.send(
      new AdminInitiateAuthCommand({
        UserPoolId: USER_POOL_ID,
        ClientId: process.env.USER_POOL_CLIENT_ID_FOR_AUTH!,
        AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
        AuthParameters: { USERNAME: args.username, PASSWORD: args.currentPassword },
      }),
    );

    // A user still on a temporary password lands here; setting it permanently
    // below resolves the challenge, so this is not an error.
    if (auth.ChallengeName && auth.ChallengeName !== 'NEW_PASSWORD_REQUIRED') {
      throw new UserError(`추가 인증이 필요합니다 (${auth.ChallengeName})`);
    }
  } catch (err) {
    if (err instanceof NotAuthorizedException) {
      throw new UserError('현재 비밀번호가 올바르지 않습니다');
    }
    throw err;
  }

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
