import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from 'react-oidc-context';
import type { AuthProviderProps } from 'react-oidc-context';
import { WebStorageStateStore } from 'oidc-client-ts';
import { App } from './App';
import { loadConfig } from './config';
import './styles.css';

const config = await loadConfig();

const oidcConfig: AuthProviderProps = {
  authority: config.cognitoAuthority,
  client_id: config.clientId,
  redirect_uri: config.redirectUri,
  post_logout_redirect_uri: config.redirectUri,
  response_type: 'code', // authorization code + PKCE
  scope: 'openid email profile',
  // The Cognito sign-in page in Korean (managed login; see LoginBranding in the stack).
  extraQueryParams: { lang: 'ko' },
  userStore: new WebStorageStateStore({ store: window.localStorage }),
  // Strip ?code=&state= from the URL after the redirect so a refresh doesn't
  // replay a spent authorization code.
  onSigninCallback: () => {
    window.history.replaceState({}, document.title, window.location.pathname);
  },
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthProvider {...oidcConfig}>
      <App config={config} />
    </AuthProvider>
  </StrictMode>,
);
