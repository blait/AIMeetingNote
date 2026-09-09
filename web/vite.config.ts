import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    sourcemap: true,
    // config.json is fetched with a top-level await before the app mounts, which
    // needs a target that supports it.
    target: 'es2022',
  },
  server: {
    port: 5173,
    // Local dev proxies /api to the deployed CloudFront domain when set, so the
    // frontend can be iterated on without redeploying.
    proxy: process.env.VITE_PROXY_TARGET
      ? { '/api': { target: process.env.VITE_PROXY_TARGET, changeOrigin: true, secure: true } }
      : undefined,
  },
});
