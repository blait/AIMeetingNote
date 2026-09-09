/**
 * Verifies the caller's Cognito ID token.
 *
 * The token arrives in `X-Id-Token`, not `Authorization`. That is forced on us:
 * CloudFront OAC with `SigningBehavior: always` signs every origin request and
 * overwrites the viewer's `Authorization` header, so a conventional
 * `Authorization: Bearer` would never reach this function. The `no-override`
 * alternative stops CloudFront signing altogether, which an AWS_IAM function
 * URL then rejects with 403 — so a custom header is the only workable route.
 */
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { runtimeConfig } from './runtime-config';

type Verifier = ReturnType<typeof CognitoJwtVerifier.create>;

/**
 * Held at module scope so the cached JWKS survives across invocations. Built
 * lazily because the client id comes from Parameter Store — see runtime-config
 * for why it cannot be an environment variable.
 */
let verifierPromise: Promise<Verifier> | undefined;

function getVerifier(): Promise<Verifier> {
  verifierPromise ??= (async () => {
    const { userPoolClientId } = await runtimeConfig();
    return CognitoJwtVerifier.create({
      userPoolId: process.env.USER_POOL_ID!,
      tokenUse: 'id',
      clientId: userPoolClientId,
    });
  })();
  return verifierPromise;
}

export interface Caller {
  /** Cognito `sub` — the stable per-user key used throughout the table. */
  sub: string;
  email?: string;
}

export class Unauthorized extends Error {}

export async function authenticate(
  headers: Record<string, string | undefined>,
): Promise<Caller> {
  // Function URL event headers are lower-cased, but be tolerant.
  const token = headers['x-id-token'] ?? headers['X-Id-Token'];
  if (!token) throw new Unauthorized('Missing X-Id-Token header');

  try {
    const payload = await (await getVerifier()).verify(token);
    return {
      sub: payload.sub,
      email: typeof payload.email === 'string' ? payload.email : undefined,
    };
  } catch (err) {
    throw new Unauthorized(`Invalid ID token: ${(err as Error).message}`);
  }
}
