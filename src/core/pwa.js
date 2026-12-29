/**
 * Progressive Web App lifecycle controller:
 * - Registers ./sw.js using relative paths for subpath compatibility.
 * - Tracks Service Worker installation/activation and update availability.
 * - Tracks online/offline network status.
 * - Captures installability prompt (`beforeinstallprompt`) when supported.
 */

import { isNativeApp, getRuntimeKind } from './native-bridge.js';

export function createPwaController(events) {
  const nativeApp = isNativeApp();
  const runtime = getRuntimeKind();
  const swSupported = !nativeApp && typeof navigator !== 'undefined' && 'serviceWorker' in navigator;

  let state = {
    online: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
    isNative: nativeApp,
    runtime,
    swSupported,
    swStatus: nativeApp ? 'native-bundled' : swSupported ? 'registering' : 'unsupported',
    swScope: nativeApp ? 'bundled-apk' : null,
    updateAvailable: false,
    canInstall: false,
  };

  /** @type {ServiceWorkerRegistration | null} */
  let registration = null;
  /** @type {any} */
  let deferredInstallPrompt = null;
  let reloadingForUpdate = false;

  function updateState(patch) {
    state = Object.freeze({ ...state, ...patch });
    events.emit('pwa:state', state);
  }

  function handleOnline() {
    updateState({ online: true });
    events.emit('pwa:connectivity', { online: true });
  }

  function handleOffline() {
    updateState({ online: false });
    events.emit('pwa:connectivity', { online: false });
  }

  function watchInstallingWorker(worker) {
    if (!worker) return;
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed') {
        if (navigator.serviceWorker.controller) {
          updateState({
            swStatus: 'update-ready',
            updateAvailable: true,
          });
          events.emit('pwa:update-available', { registration });
        } else {
          updateState({ swStatus: 'cached-offline-ready' });
        }
      } else if (worker.state === 'activated') {
        updateState({ swStatus: 'active' });
      }
    });
  }

  async function registerServiceWorker() {
    if (nativeApp) {
      updateState({ swStatus: 'native-bundled', swScope: 'bundled-apk' });
      return;
    }
    if (!state.swSupported) {
      updateState({ swStatus: 'unsupported' });
      return;
    }

    try {
      registration = await navigator.serviceWorker.register('./sw.js', {
        scope: './',
        updateViaCache: 'none',
      });

      const currentStatus = registration.active
        ? 'active'
        : registration.installing
          ? 'installing'
          : registration.waiting
            ? 'update-ready'
            : 'registered';

      updateState({
        swStatus: currentStatus,
        swScope: registration.scope,
        updateAvailable: Boolean(registration.waiting && navigator.serviceWorker.controller),
      });

      if (registration.installing) {
        watchInstallingWorker(registration.installing);
      }

      registration.addEventListener('updatefound', () => {
        watchInstallingWorker(registration.installing);
      });

      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloadingForUpdate) {
          window.location.reload();
        }
      });
    } catch (error) {
      console.error('[PWA] Service Worker registration failed:', error);
      updateState({ swStatus: 'error' });
    }
  }

  async function applyUpdate() {
    if (!registration || !registration.waiting) {
      return false;
    }
    reloadingForUpdate = true;
    registration.waiting.postMessage({ type: 'SKIP_WAITING' });
    return true;
  }

  async function checkForUpdate() {
    if (!registration) return false;
    try {
      await registration.update();
      return true;
    } catch {
      return false;
    }
  }

  async function promptInstall() {
    if (!deferredInstallPrompt) return false;
    deferredInstallPrompt.prompt();
    const result = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    updateState({ canInstall: false });
    return result?.outcome === 'accepted';
  }

  function start() {
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      deferredInstallPrompt = event;
      updateState({ canInstall: true });
    });

    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      updateState({ canInstall: false });
      events.emit('pwa:installed');
    });

    updateState({ online: navigator.onLine !== false });
    registerServiceWorker();
  }

  return Object.freeze({
    start,
    getState: () => state,
    applyUpdate,
    checkForUpdate,
    promptInstall,
  });
}
