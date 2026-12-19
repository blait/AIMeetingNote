/**
 * Who is signed in, and the token the API is called with.
 *
 * Sign-in happens in the app itself (components/SignIn.tsx), not on Cognito's
 * hosted page. That page could be given the app's colours but not its font size,
 * and at 14px an iPhone zooms into its fields on every tap; opened from the home
 * screen it also left the app for a separate browser sheet. Amplify Auth talks to
 * the user pool directly instead: SRP, so the password itself never leaves the
 * browser; tokens refreshed by Amplify.
 *
 * 「로그인 유지」 decides where the tokens live. Kept: localStorage, so the app opens
 * signed in until the refresh token runs out (its validity, 30 days, counted from
 * the sign-in: Cognito never extends it, even with rotation). Not kept:
 * sessionStorage, so closing the tab, the browser or the app signs out.
 */
import { Amplify } from 'aws-amplify';
import { fetchAuthSession, signOut as amplifySignOut } from 'aws-amplify/auth';
import { cognitoUserPoolsTokenProvider } from 'aws-amplify/auth/cognito';
import { defaultStorage, Hub, sessionStorage } from 'aws-amplify/utils';
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { AppConfig } from './config';

/** The device's 「로그인 유지」 choice, remembered for the next sign-in. On unless turned off. */
const KEEP_KEY = 'monolith:keep-signed-in';
export const keepSignedIn = () => localStorage.getItem(KEEP_KEY) !== '0';

/** Chooses where the next sign-in's tokens go. Call before signing in. */
export function setKeepSignedIn(keep: boolean) {
  localStorage.setItem(KEEP_KEY, keep ? '1' : '0');
  cognitoUserPoolsTokenProvider.setKeyValueStorage(keep ? defaultStorage : sessionStorage);
  // Not kept: nothing of an earlier session may stay behind in the lasting store.
  if (!keep) for (const key of Object.keys(localStorage)) if (key.startsWith('CognitoIdentityServiceProvider.')) localStorage.removeItem(key);
}

export function configureAuth(config: AppConfig) {
  Amplify.configure({
    Auth: { Cognito: { userPoolId: config.userPoolId, userPoolClientId: config.clientId, loginWith: { email: true } } },
  });
  cognitoUserPoolsTokenProvider.setKeyValueStorage(keepSignedIn() ? defaultStorage : sessionStorage);
  // Tokens the hosted-page sign-in left behind. Nothing reads them any more.
  for (const key of Object.keys(localStorage)) if (key.startsWith('oidc.')) localStorage.removeItem(key);
}

/** The ID token for the API, refreshed when it has expired; undefined when signed out. */
export async function idToken(): Promise<string | undefined> {
  try {
    return (await fetchAuthSession()).tokens?.idToken?.toString();
  } catch {
    return undefined; // offline with an expired token, or no session
  }
}

type Status = 'loading' | 'signedIn' | 'signedOut';

interface AuthState {
  status: Status;
  /** Called by the sign-in form once Cognito has issued tokens. */
  signedIn: () => void;
  /** Ends the session here and revokes its refresh token, then starts the page afresh. */
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthState | undefined>(undefined);

/** Errors after which the stored session is gone for good (Amplify has cleared it). */
const SESSION_ENDED = /NotAuthorized|TokenRevoked|UserNotFound/;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');

  useEffect(() => {
    void idToken().then((token) => setStatus((s) => (s === 'loading' ? (token ? 'signedIn' : 'signedOut') : s)));
    return Hub.listen('auth', ({ payload }) => {
      if (payload.event === 'signedIn') setStatus('signedIn');
      else if (payload.event === 'signedOut') setStatus('signedOut');
      // A refresh that failed for want of a network keeps the tokens: stay signed in,
      // so a recording made offline is not interrupted by the sign-in form.
      else if (payload.event === 'tokenRefresh_failure') {
        const name = (payload.data as { error?: { name?: string } } | undefined)?.error?.name ?? '';
        if (SESSION_ENDED.test(name)) setStatus('signedOut');
      }
    });
  }, []);

  const signedIn = useCallback(() => setStatus('signedIn'), []);
  const signOut = useCallback(async () => {
    try {
      await amplifySignOut();
    } finally {
      // A fresh page, so nothing of this account is left in memory for the next one.
      window.location.replace('/');
    }
  }, []);

  const value = useMemo(() => ({ status, signedIn, signOut }), [status, signedIn, signOut]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const state = useContext(AuthContext);
  if (!state) throw new Error('useAuth outside AuthProvider');
  return state;
}
