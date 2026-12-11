// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import type { UserConfig } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import viteConfig from '../../vite.config';

const WORKSPACE_ROOT = path.resolve(__dirname, '../..');

function extractHeadInlineScript(html: string): string {
  const headMatch = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
  expect(headMatch, 'index.html must contain a <head> section').not.toBeNull();
  const headHtml = headMatch![1];

  const inlineScripts = Array.from(
    headHtml.matchAll(/<script(?:\s+([^>]*))?>([\s\S]*?)<\/script>/gi),
  ).filter((match) => !/\bsrc\s*=/i.test(match[1] ?? ''));

  expect(
    inlineScripts.length,
    'index.html <head> must contain an inline cleanup <script>',
  ).toBeGreaterThan(0);
  const swScript = inlineScripts.find((match) =>
    match[2].includes('serviceWorker'),
  );
  expect(
    swScript,
    'index.html <head> must contain the Service Worker cleanup inline <script>',
  ).toBeDefined();
  return swScript![2];
}

describe('devServerConfig', () => {
  it('configures vite.config.ts server and preview deterministically on IPv4 loopback', async () => {
    const resolved: UserConfig =
      typeof viteConfig === 'function'
        ? await viteConfig({ command: 'serve', mode: 'development' })
        : viteConfig;

    expect(resolved.server?.host).toBe('127.0.0.1');
    expect(resolved.server?.port).toBe(5173);
    expect(resolved.server?.strictPort).toBe(true);
    expect(resolved.preview?.host).toBe('127.0.0.1');
    expect(resolved.preview?.port).toBe(4173);
    expect(resolved.preview?.strictPort).toBe(true);
  });

  it('defines mock:supabase script with PowerShell 5.1 compatible syntax and preserves exact runtime dependencies', () => {
    const pkgRaw = fs.readFileSync(path.join(WORKSPACE_ROOT, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
    };

    const mockScript = pkg.scripts?.['mock:supabase'];
    expect(mockScript).toBe('node tests/e2e/supabase-mock-server.mjs');
    // Ensure no POSIX-only env assignments (e.g., VAR=val cmd) or && chaining in mock:supabase
    expect(mockScript).not.toMatch(/^[A-Z0-9_]+=/);
    expect(mockScript).not.toContain('&&');

    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([
      '@supabase/supabase-js',
      'react',
      'react-dom',
    ]);
  });

  it('places try/catch-guarded loopback-only Service Worker cleanup script in index.html before /src/main.tsx', async () => {
    const html = fs.readFileSync(path.join(WORKSPACE_ROOT, 'index.html'), 'utf8');

    const cleanupScriptIndex = html.indexOf('getRegistrations');
    const mainModuleIndex = html.indexOf('/src/main.tsx');
    expect(cleanupScriptIndex).toBeGreaterThan(-1);
    expect(mainModuleIndex).toBeGreaterThan(-1);
    expect(cleanupScriptIndex).toBeLessThan(mainModuleIndex);

    const inlineScript = extractHeadInlineScript(html);
    expect(inlineScript).toContain('try');
    expect(inlineScript).toContain('catch');

    // Executes unregistration on all loopback hostnames
    for (const hostname of ['localhost', '127.0.0.1', '[::1]']) {
      const unregisterA = vi.fn(async () => true);
      const unregisterB = vi.fn(async () => {
        throw new Error('unregister failed');
      });
      const getRegistrations = vi.fn(async () => [
        { unregister: unregisterA },
        { unregister: unregisterB },
      ]);

      vm.runInNewContext(inlineScript, {
        location: { hostname },
        navigator: {
          serviceWorker: {
            getRegistrations,
          },
        },
      });

      expect(getRegistrations).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      await Promise.resolve();
      expect(unregisterA).toHaveBeenCalledTimes(1);
      expect(unregisterB).toHaveBeenCalledTimes(1);
    }

    // Does NOT execute on non-loopback hostnames
    const prodGetRegistrations = vi.fn(async () => []);
    vm.runInNewContext(inlineScript, {
      location: { hostname: 'meet.example.com' },
      navigator: {
        serviceWorker: {
          getRegistrations: prodGetRegistrations,
        },
      },
    });
    expect(prodGetRegistrations).not.toHaveBeenCalled();

    // Does not throw when navigator is unavailable or getRegistrations throws synchronously
    expect(() =>
      vm.runInNewContext(inlineScript, {
        location: { hostname: 'localhost' },
      }),
    ).not.toThrow();

    expect(() =>
      vm.runInNewContext(inlineScript, {
        location: { hostname: 'localhost' },
        navigator: {
          serviceWorker: {
            getRegistrations: () => {
              throw new Error('SecurityError');
            },
          },
        },
      }),
    ).not.toThrow();
  });

  it('implements public/sw.js install skipWaiting and activate cache-clear + self-unregistration even when caches throws', async () => {
    const swPath = path.join(WORKSPACE_ROOT, 'public/sw.js');
    expect(fs.existsSync(swPath)).toBe(true);
    const swSource = fs.readFileSync(swPath, 'utf8');

    const setupWorker = (opts: { cachesImpl?: unknown; includeCaches?: boolean }) => {
      const listeners = new Map<string, (event: { waitUntil: (p: Promise<unknown>) => void }) => void>();
      const skipWaiting = vi.fn(async () => undefined);
      const unregister = vi.fn(async () => true);

      const sandbox: Record<string, unknown> = {
        Promise,
        addEventListener: (
          type: string,
          cb: (event: { waitUntil: (p: Promise<unknown>) => void }) => void,
        ) => {
          listeners.set(type, cb);
        },
        skipWaiting,
        registration: {
          unregister,
        },
      };
      if (opts.includeCaches !== false) {
        sandbox.caches = opts.cachesImpl;
      }
      sandbox.self = sandbox;

      vm.runInNewContext(swSource, sandbox);

      return { listeners, skipWaiting, unregister };
    };

    // 1. Happy path: install calls skipWaiting, activate clears caches and unregisters
    const deleteCache = vi.fn(async () => true);
    const keysCache = vi.fn(async () => ['vite-cache-v1', 'app-shell-v2']);
    const happy = setupWorker({
      cachesImpl: {
        keys: keysCache,
        delete: deleteCache,
      },
    });

    const installHandler = happy.listeners.get('install');
    const activateHandler = happy.listeners.get('activate');
    expect(installHandler).toBeTypeOf('function');
    expect(activateHandler).toBeTypeOf('function');

    const installPromises: Promise<unknown>[] = [];
    installHandler!({ waitUntil: (p) => installPromises.push(p) });
    expect(installPromises).toHaveLength(1);
    await Promise.all(installPromises);
    expect(happy.skipWaiting).toHaveBeenCalledTimes(1);

    const activatePromises: Promise<unknown>[] = [];
    activateHandler!({ waitUntil: (p) => activatePromises.push(p) });
    expect(activatePromises).toHaveLength(1);
    await Promise.all(activatePromises);
    expect(keysCache).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledWith('vite-cache-v1');
    expect(deleteCache).toHaveBeenCalledWith('app-shell-v2');
    expect(happy.unregister).toHaveBeenCalledTimes(1);

    // 2. Throwing caches.keys(): unregister still executes cleanly
    const throwingKeys = vi.fn(async () => {
      throw new Error('SecurityError: CacheStorage disabled');
    });
    const failingCaches = setupWorker({
      cachesImpl: {
        keys: throwingKeys,
        delete: vi.fn(async () => true),
      },
    });

    const failingActivatePromises: Promise<unknown>[] = [];
    failingCaches.listeners.get('activate')!({
      waitUntil: (p) => failingActivatePromises.push(p),
    });
    await expect(Promise.all(failingActivatePromises)).resolves.toBeDefined();
    expect(throwingKeys).toHaveBeenCalledTimes(1);
    expect(failingCaches.unregister).toHaveBeenCalledTimes(1);

    // 3. Missing caches API: unregister still executes cleanly
    const noCaches = setupWorker({ includeCaches: false });
    const noCachesPromises: Promise<unknown>[] = [];
    noCaches.listeners.get('activate')!({
      waitUntil: (p) => noCachesPromises.push(p),
    });
    await expect(Promise.all(noCachesPromises)).resolves.toBeDefined();
    expect(noCaches.unregister).toHaveBeenCalledTimes(1);
  });
});
