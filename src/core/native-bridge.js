/**
 * Zero-bundler Capacitor native WebView bridge for LN Shelf.
 *
 * Inside the Capacitor Android APK WebView, Capacitor exposes `window.Capacitor`
 * and registered native plugins (including `@capacitor/app` on
 * `window.Capacitor.Plugins.App`). On standard Web / GitHub Pages PWA browsers,
 * every helper degrades cleanly to a no-op with zero errors.
 */

/**
 * Detect whether the app is running inside a native Capacitor WebView shell.
 *
 * @param {any} [win]
 * @returns {boolean}
 */
export function isNativeApp(win = typeof window !== 'undefined' ? window : null) {
  try {
    const cap = win?.Capacitor;
    if (!cap) return false;
    if (typeof cap.isNativePlatform === 'function') {
      return Boolean(cap.isNativePlatform());
    }
    if (typeof cap.getPlatform === 'function') {
      const platform = String(cap.getPlatform() || '').toLowerCase();
      return platform === 'android' || platform === 'ios';
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Return a human-readable runtime label for diagnostics & settings.
 *
 * @param {any} [win]
 * @returns {'android-apk' | 'ios-app' | 'web-pwa'}
 */
export function getRuntimeKind(win = typeof window !== 'undefined' ? window : null) {
  if (!isNativeApp(win)) return 'web-pwa';
  try {
    const platform =
      typeof win?.Capacitor?.getPlatform === 'function'
        ? String(win.Capacitor.getPlatform() || '').toLowerCase()
        : 'android';
    return platform === 'ios' ? 'ios-app' : 'android-apk';
  } catch {
    return 'android-apk';
  }
}

/**
 * Return a user-facing runtime label.
 *
 * @param {any} [win]
 * @returns {string}
 */
export function getRuntimeLabel(win = typeof window !== 'undefined' ? window : null) {
  const kind = getRuntimeKind(win);
  if (kind === 'android-apk') return 'Android APK (Capacitor)';
  if (kind === 'ios-app') return 'iOS App (Capacitor)';
  return 'Web PWA';
}

/**
 * Attach the Capacitor Android hardware Back button listener (`@capacitor/app`)
 * and coordinate it with `onBack({ canGoBack })`.
 *
 * Expected `onBack` return values:
 * - `'dismissed'`      — an open overlay/modal/sheet was closed; stay on screen.
 * - `'navigate-back'`  — navigate back in history (or return to `#/library`).
 * - `'exit'`           — on root `#/library` with nothing open; exit the app.
 *
 * @param {(info: { canGoBack: boolean }) => ('dismissed' | 'navigate-back' | 'exit')} onBack
 * @param {{ win?: any }} [options]
 * @returns {{ active: boolean, destroy: () => void }}
 */
export function attachHardwareBackButton(
  onBack,
  { win = typeof window !== 'undefined' ? window : null } = {}
) {
  if (!isNativeApp(win) || typeof onBack !== 'function') {
    return Object.freeze({ active: false, destroy() {} });
  }

  const appPlugin = win?.Capacitor?.Plugins?.App;
  if (!appPlugin || typeof appPlugin.addListener !== 'function') {
    return Object.freeze({ active: false, destroy() {} });
  }

  let disposed = false;
  /** @type {{ remove?: () => any } | null} */
  let listenerHandle = null;

  const handleBackEvent = (event) => {
    if (disposed) return;
    const canGoBack = Boolean(event?.canGoBack);
    let outcome = 'dismissed';
    try {
      outcome = onBack({ canGoBack }) || 'dismissed';
    } catch {
      outcome = 'dismissed';
    }

    if (outcome === 'dismissed') {
      return;
    }

    if (outcome === 'navigate-back') {
      if (canGoBack && win?.history && typeof win.history.back === 'function') {
        win.history.back();
      }
      return;
    }

    if (outcome === 'exit' && typeof appPlugin.exitApp === 'function') {
      try {
        appPlugin.exitApp();
      } catch {
        // Ignore platform exit errors
      }
    }
  };

  try {
    const maybeHandle = appPlugin.addListener('backButton', handleBackEvent);
    if (maybeHandle && typeof maybeHandle.then === 'function') {
      maybeHandle
        .then((resolved) => {
          if (disposed) {
            resolved?.remove?.();
          } else {
            listenerHandle = resolved;
          }
        })
        .catch(() => {
          // Non-fatal plugin listener error
        });
    } else if (maybeHandle && typeof maybeHandle.remove === 'function') {
      listenerHandle = maybeHandle;
    }
  } catch {
    return Object.freeze({ active: false, destroy() {} });
  }

  return Object.freeze({
    active: true,
    destroy() {
      disposed = true;
      try {
        listenerHandle?.remove?.();
      } catch {
        // Ignore cleanup errors
      }
      listenerHandle = null;
    },
  });
}
