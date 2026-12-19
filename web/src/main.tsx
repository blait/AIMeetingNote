import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { AuthProvider, configureAuth } from './auth';
import { loadConfig } from './config';
import './styles.css';

const config = await loadConfig();
configureAuth(config);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthProvider>
      <App config={config} />
    </AuthProvider>
  </StrictMode>,
);
