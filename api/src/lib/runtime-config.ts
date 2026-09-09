/**
 * The user pool client id, which is only known once Cognito exists.
 *
 * It cannot be a plain Lambda environment variable. The API function is a
 * CloudFront origin, so CloudFront depends on it; the user pool client's
 * callback URLs embed the CloudFront domain, so the client depends on
 * CloudFront. Passing the client id in as an env var would close that loop and
 * CloudFormation rejects the cycle.
 *
 * Reading it from Parameter Store at cold start breaks the edge: the parameter
 * *name* is a static string, so no dependency is created.
 */
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

const ssm = new SSMClient({});
const PREFIX = process.env.CONFIG_PARAM_PREFIX!;

let cached: string | undefined;

export async function userPoolClientId(): Promise<string> {
  if (cached) return cached;

  const name = `${PREFIX}/user-pool-client-id`;
  const res = await ssm.send(new GetParameterCommand({ Name: name }));
  const value = res.Parameter?.Value;
  if (!value) throw new Error(`Missing SSM parameter ${name}`);

  cached = value;
  return value;
}
