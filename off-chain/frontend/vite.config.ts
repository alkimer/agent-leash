import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Reads one key from the root `.env` without executing it, so the dev proxy
 * points at the same host/port the API server binds to (it reads HOST/PORT).
 */
function envValue(key: string): string | undefined {
  const file = resolve(repoRoot, '.env');
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, 'utf8')
    .split('\n')
    .reverse()
    .find((l) => new RegExp(`^\\s*${key}=`).test(l));
  if (!line) return undefined;
  const value = line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '');
  return value || undefined;
}

/**
 * Dev proxy for `/api`.
 *
 * SECURITY (AL-01, decision 2 of the 12/12 remediation brief): this proxy used
 * to read `data/private/<network>/admin-api-token` and attach it to every
 * unauthenticated request, which handed administrator rights to any anonymous
 * visitor of the dev server. That injection is gone. The proxy now only
 * forwards requests, headers included; whoever wants write access must present
 * their own credential. Protecting the console is a separate, independent
 * authentication layer (Basic Auth over TLS in front of the published site —
 * see docs/deploy-vps.md), never a token smuggled in by the proxy.
 */
const apiTarget =
  process.env.AGENT_LEASH_API_TARGET?.trim() ||
  `http://${envValue('HOST') ?? '127.0.0.1'}:${envValue('PORT') ?? '3001'}`;

export default defineConfig({
  plugins: [react()],
  server: {
    host: process.env.WEB_HOST?.trim() || '127.0.0.1',
    port: Number.parseInt(process.env.WEB_PORT ?? '5173', 10),
    // Fallback for machines that ran out of inotify instances (the watcher then
    // dies with EMFILE/ENOSPC). `dev.sh` retries with this flag set.
    ...(process.env.AGENT_LEASH_WATCH_POLLING === '1'
      ? { watch: { usePolling: true, interval: 400 } }
      : {}),
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
      },
    },
  },
});
