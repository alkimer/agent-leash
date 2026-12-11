import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * MVP: the local dashboard needs no login. This dev proxy (Node, on this machine) adds the admin
 * token to every /api request that has no Authorization header. The token stays server-side: it is
 * never in the browser bundle nor in VITE_* variables. Agents and owners keep using their own tokens.
 * Read on every request, so it also works when the API creates the token file after Vite starts.
 */
function adminToken(): string | undefined {
  const fromEnv = process.env.API_AUTH_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  for (const network of ['preprod', 'devnet']) {
    const file = resolve(repoRoot, 'data/private', network, 'admin-api-token');
    if (existsSync(file)) return readFileSync(file, 'utf8').trim() || undefined;
  }
  return undefined;
}

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq, req) => {
            const token = adminToken();
            if (token && !req.headers.authorization) {
              proxyReq.setHeader('Authorization', `Bearer ${token}`);
            }
          });
        },
      },
    },
  },
});
