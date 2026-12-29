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

/* ==========================================================================
   Native Android Text-to-Speech Adapter (@capacitor-community/text-to-speech)
   ========================================================================== */

export const NATIVE_TTS_MAX_CHUNK_CHARS = 3500;

/**
 * Split long speech text into chunks `<= maxChars` (default 3,500 chars to stay
 * safely below Android TextToSpeech's ~4,000-char limit), preferring sentence
 * endings, then newlines/whitespace, and hard-slicing only as a last resort.
 *
 * @param {string} rawText
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function chunkSpeechText(rawText, maxChars = NATIVE_TTS_MAX_CHUNK_CHARS) {
  const text = String(rawText || '').trim();
  if (!text) return [];
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : NATIVE_TTS_MAX_CHUNK_CHARS;
  if (text.length <= limit) return [text];

  /** @type {string[]} */
  const chunks = [];
  let cursor = 0;

  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text[cursor])) {
      cursor += 1;
    }
    if (cursor >= text.length) break;

    const remaining = text.length - cursor;
    if (remaining <= limit) {
      const tail = text.slice(cursor).trim();
      if (tail) chunks.push(tail);
      break;
    }

    const windowSlice = text.slice(cursor, cursor + limit);
    let splitLen = -1;

    // 1. Prefer sentence boundary in the latter half of the chunk window
    const minGoodSplit = Math.floor(limit * 0.45);
    for (let i = windowSlice.length - 1; i >= minGoodSplit; i -= 1) {
      const ch = windowSlice[i];
      if (ch === '.' || ch === '!' || ch === '?' || ch === '。' || ch === '！' || ch === '？') {
        const nextChar = windowSlice[i + 1] || '';
        if (ch === '。' || ch === '！' || ch === '？' || !nextChar || /\s|["'”’)\]]/.test(nextChar)) {
          splitLen = i + 1;
          break;
        }
      }
    }

    // 2. Fall back to newline or whitespace boundary
    if (splitLen === -1) {
      const lastSpace = windowSlice.search(/\s[^\s]*$/);
      if (lastSpace >= Math.floor(limit * 0.25)) {
        splitLen = lastSpace;
      }
    }

    // 3. Hard slice for unbroken long tokens (avoid splitting surrogate pairs)
    if (splitLen <= 0) {
      splitLen = limit;
      const lastCode = windowSlice.charCodeAt(splitLen - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff && splitLen > 1) {
        splitLen -= 1;
      }
    }

    const piece = text.slice(cursor, cursor + splitLen).trim();
    if (piece) chunks.push(piece);
    cursor += splitLen;
  }

  return chunks;
}

/**
 * Format a distinct human-readable Android voice label including `voiceURI`
 * whenever multiple voices share the same language/country display name.
 *
 * @param {Record<string, any>} rawVoice
 * @returns {string}
 */
export function formatDistinctNativeVoiceName(rawVoice) {
  const baseName = String(rawVoice?.name || '').trim();
  const voiceUri = String(rawVoice?.voiceURI || '').trim();
  if (baseName && voiceUri) {
    if (baseName.toLowerCase().includes(voiceUri.toLowerCase())) {
      return baseName;
    }
    return `${baseName} (${voiceUri})`;
  }
  return baseName || voiceUri || String(rawVoice?.lang || 'System Voice').trim();
}

function isLikelyLanguageError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('lang') ||
    msg.includes('locale') ||
    msg.includes('not supported') ||
    msg.includes('unsupported')
  );
}

/**
 * Create a Web Speech API-compatible `{ speechSynthesis, UtteranceCtor }` adapter
 * backed by `@capacitor-community/text-to-speech` (`window.Capacitor.Plugins.TextToSpeech`).
 *
 * Returns `null` on standard Web browsers or when the native plugin is unavailable.
 *
 * @param {{ win?: any, plugin?: any, maxChunkChars?: number }} [options]
 * @returns {{ speechSynthesis: any, UtteranceCtor: any, isNativeAdapter: true } | null}
 */
export function createNativeTtsAdapter({
  win = typeof window !== 'undefined' ? window : null,
  plugin = null,
  maxChunkChars = NATIVE_TTS_MAX_CHUNK_CHARS,
} = {}) {
  const nativePlugin =
    plugin || (isNativeApp(win) ? win?.Capacitor?.Plugins?.TextToSpeech : null);
  if (
    !nativePlugin ||
    typeof nativePlugin.speak !== 'function' ||
    typeof nativePlugin.stop !== 'function'
  ) {
    return null;
  }

  let utteranceSeq = 0;
  /** @type {Array<Record<string, any>>} */
  let cachedVoices = [];
  let voicesLoaded = false;
  let voicesFetchInFlight = false;
  /** @type {Set<() => void>} */
  const voicesChangedListeners = new Set();

  function notifyVoicesChanged() {
    for (const listener of [...voicesChangedListeners]) {
      try {
        listener();
      } catch {
        // Ignore listener errors
      }
    }
  }

  function triggerVoiceLoad() {
    if (voicesLoaded || voicesFetchInFlight) return;
    if (typeof nativePlugin.getSupportedVoices !== 'function') return;
    voicesFetchInFlight = true;
    Promise.resolve()
      .then(() => nativePlugin.getSupportedVoices())
      .then((res) => {
        const rawList = Array.isArray(res?.voices)
          ? res.voices
          : Array.isArray(res)
            ? res
            : [];
        const normalized = rawList
          .map((v, idx) => {
            if (!v || typeof v !== 'object') return null;
            const voiceURI = String(v.voiceURI || v.name || `native-voice-${idx}`).trim();
            return Object.freeze({
              voiceURI,
              name: formatDistinctNativeVoiceName({ ...v, voiceURI }),
              lang: String(v.lang || '').trim(),
              localService: v.localService !== false,
              default: Boolean(v.default),
              _nativeIndex: idx,
            });
          })
          .filter(Boolean);

        // Requirement #4: Do NOT negatively cache empty or failed results
        if (normalized.length > 0) {
          cachedVoices = normalized;
          voicesLoaded = true;
          notifyVoicesChanged();
        }
      })
      .catch(() => {
        // Leave voicesLoaded = false so subsequent getVoices() calls retry cleanly
      })
      .finally(() => {
        voicesFetchInFlight = false;
      });
  }

  function stopNativeSync() {
    // Requirement #1: Increment utteranceSeq synchronously so in-flight Promises never fire onend
    utteranceSeq += 1;
    try {
      const stopRes = nativePlugin.stop();
      if (stopRes && typeof stopRes.catch === 'function') {
        stopRes.catch(() => {});
      }
    } catch {
      // Ignore native stop errors
    }
  }

  class NativeSpeechUtterance {
    constructor(text = '') {
      this.text = String(text || '');
      this.lang = '';
      this.rate = 1;
      this.pitch = 1;
      this.volume = 1;
      this.voice = null;
      this.onstart = null;
      this.onend = null;
      this.onerror = null;
      this.onpause = null;
      this.onresume = null;
    }
  }

  async function speakChunkWithLangFallback(chunkText, baseOpts, mySeq) {
    try {
      await nativePlugin.speak({ ...baseOpts, text: chunkText });
      return { ok: true, usedFallbackLang: false };
    } catch (firstErr) {
      if (mySeq !== utteranceSeq) {
        return { ok: false, canceled: true };
      }
      // Requirement #5: If explicit lang failed, retry once with device default language
      if (baseOpts.lang) {
        const fallbackOpts = { ...baseOpts };
        delete fallbackOpts.lang;
        try {
          await nativePlugin.speak({ ...fallbackOpts, text: chunkText });
          return { ok: true, usedFallbackLang: true };
        } catch (secondErr) {
          if (mySeq !== utteranceSeq) {
            return { ok: false, canceled: true };
          }
          return {
            ok: false,
            canceled: false,
            errorCode:
              isLikelyLanguageError(firstErr) || isLikelyLanguageError(secondErr)
                ? 'language-unavailable'
                : 'synthesis-failed',
          };
        }
      }
      return {
        ok: false,
        canceled: false,
        errorCode: isLikelyLanguageError(firstErr)
          ? 'language-unavailable'
          : 'synthesis-failed',
      };
    }
  }

  const speechSynthesisAdapter = {
    getVoices() {
      if (!voicesLoaded) {
        triggerVoiceLoad();
      }
      return cachedVoices;
    },

    addEventListener(eventName, listener) {
      if (eventName === 'voiceschanged' && typeof listener === 'function') {
        voicesChangedListeners.add(listener);
      }
    },

    removeEventListener(eventName, listener) {
      if (eventName === 'voiceschanged' && typeof listener === 'function') {
        voicesChangedListeners.delete(listener);
      }
    },

    cancel() {
      stopNativeSync();
    },

    // Requirement #1: Increment utteranceSeq on pause() so a finishing paragraph's
    // Promise resolution can never fire onend and advance after tapping Pause.
    pause() {
      stopNativeSync();
    },

    speak(utt) {
      stopNativeSync();
      const mySeq = utteranceSeq;
      const chunks = chunkSpeechText(utt?.text || '', maxChunkChars);
      if (chunks.length === 0) {
        Promise.resolve().then(() => {
          if (mySeq === utteranceSeq) {
            utt?.onend?.();
          }
        });
        return;
      }

      const baseOpts = {
        rate: Number.isFinite(utt?.rate) ? utt.rate : 1,
        pitch: Number.isFinite(utt?.pitch) ? utt.pitch : 1,
        volume: Number.isFinite(utt?.volume) ? utt.volume : 1,
      };
      const reqLang = String(utt?.lang || utt?.voice?.lang || '').trim();
      if (reqLang) {
        baseOpts.lang = reqLang;
      }
      if (Number.isInteger(utt?.voice?._nativeIndex)) {
        baseOpts.voice = utt.voice._nativeIndex;
      }

      (async () => {
        if (mySeq !== utteranceSeq) return;
        utt?.onstart?.();

        let activeOpts = { ...baseOpts };
        for (let i = 0; i < chunks.length; i += 1) {
          if (mySeq !== utteranceSeq) return;
          const res = await speakChunkWithLangFallback(chunks[i], activeOpts, mySeq);
          if (mySeq !== utteranceSeq || res.canceled) return;
          if (!res.ok) {
            utt?.onerror?.({ error: res.errorCode || 'synthesis-failed' });
            return;
          }
          if (res.usedFallbackLang && activeOpts.lang) {
            // Keep using device default language for remaining chunks of this paragraph
            const nextOpts = { ...activeOpts };
            delete nextOpts.lang;
            activeOpts = nextOpts;
          }
        }

        if (mySeq === utteranceSeq) {
          utt?.onend?.();
        }
      })();
    },
  };

  return Object.freeze({
    speechSynthesis: speechSynthesisAdapter,
    UtteranceCtor: NativeSpeechUtterance,
    isNativeAdapter: true,
  });
}
