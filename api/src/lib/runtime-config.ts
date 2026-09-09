/**
 * Values that are only known once CloudFront and Cognito exist.
 *
 * These cannot be plain Lambda environment variables. The API function is a
 * CloudFront origin, so CloudFront depends on it; passing the distribution
 * domain (or the user pool client, whose callback URLs contain that domain) as
 * an env var would make the function depend on CloudFront in turn, and
 * CloudFormation rejects the cycle.
 *
 * Reading them from Parameter Store at cold start breaks the edge: the
 * parameter *names* are static strings, so no dependency is created.
 */
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';

const ssm = new SSMClient({});
const PREFIX = process.env.CONFIG_PARAM_PREFIX!;

export interface RuntimeConfig {
  siteOrigin: string;
  userPoolClientId: string;
}

let cached: RuntimeConfig | undefined;

export async function runtimeConfig(): Promise<RuntimeConfig> {
  if (cached) return cached;

  const originName = `${PREFIX}/site-origin`;
  const clientName = `${PREFIX}/user-pool-client-id`;
  const res = await ssm.send(new GetParametersCommand({ Names: [originName, clientName] }));

  const byName = new Map<string, string>();
  for (const p of res.Parameters ?? []) {
    if (p.Name && p.Value) byName.set(p.Name, p.Value);
  }

  const siteOrigin = byName.get(originName);
  const userPoolClientId = byName.get(clientName);
  if (!siteOrigin || !userPoolClientId) {
    throw new Error(`Missing runtime config parameters under ${PREFIX}`);
  }

  const config: RuntimeConfig = { siteOrigin, userPoolClientId };
  cached = config;
  return config;
}
