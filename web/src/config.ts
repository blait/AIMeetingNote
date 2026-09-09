/**
 * Runtime configuration.
 *
 * Fetched from /config.json rather than baked in at build time. The CDK stack
 * writes that file during deployment with the resolved Cognito and CloudFront
 * values, so the frontend never needs rebuilding to learn them.
 */
export interface AppConfig {
  region: string;
  userPoolId: string;
  clientId: string;
  cognitoAuthority: string;
  cognitoDomain: string;
  redirectUri: string;
  apiBase: string;
}

let cached: AppConfig | undefined;

export async function loadConfig(): Promise<AppConfig> {
  if (cached) return cached;
  const res = await fetch('/config.json', { cache: 'no-store' });
  if (!res.ok) throw new Error(`Could not load /config.json (${res.status})`);
  cached = (await res.json()) as AppConfig;
  return cached;
}
