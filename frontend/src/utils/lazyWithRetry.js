import { lazy } from 'react';

const RELOAD_COOLDOWN_MS = 15000;
const GLOBAL_RELOAD_KEY = 'devsup:chunk-reload-ts';

export function isChunkLoadError(error) {
  if (!error) return false;
  const message = String(error?.message || error || '').toLowerCase();
  const name = String(error?.name || '').toLowerCase();
  return (
    name === 'chunkloaderror' ||
    message.includes('failed to fetch dynamically imported module') ||
    message.includes('importing a module script failed') ||
    message.includes('error loading dynamically imported module') ||
    message.includes('unable to preload css') ||
    message.includes('loading chunk')
  );
}

export function attemptChunkReload(key = 'app') {
  try {
    const now = Date.now();
    const lastReload = Number(sessionStorage.getItem(GLOBAL_RELOAD_KEY) || 0);
    if (lastReload && now - lastReload < RELOAD_COOLDOWN_MS) {
      return false;
    }
    sessionStorage.setItem(GLOBAL_RELOAD_KEY, String(now));
    sessionStorage.setItem(`${GLOBAL_RELOAD_KEY}:${key}`, String(now));
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

export function lazyWithRetry(importFn, key = 'chunk') {
  return lazy(async () => {
    try {
      const mod = await importFn();
      // Clear reload guard on successful import so future deploys can auto-recover
      try {
        sessionStorage.removeItem(`${GLOBAL_RELOAD_KEY}:${key}`);
      } catch {
        // ignore storage errors
      }
      return mod;
    } catch (error) {
      if (isChunkLoadError(error)) {
        const reloaded = attemptChunkReload(key);
        if (reloaded) {
          // Keep Suspense pending while browser reloads the fresh version
          return new Promise(() => {});
        }
      }
      throw error;
    }
  });
}
