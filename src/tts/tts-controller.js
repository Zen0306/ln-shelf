/**
 * Controlled Sequential Web Speech API TTS Controller (Phase 6 — Stage 3).
 *
 * Architecture & Safety Contracts:
 * - Feeds strictly ONE `SpeechSynthesisUtterance` per paragraph from raw
 *   `paragraph.text` (NEVER Bionic Reading DOM markup or an entire episode).
 * - Explicit state machine: `idle | speaking | paused | stopped | unsupported | error`.
 * - Monotonic `speechSessionId` guard rejects delayed/stale `onstart`/`onend`/
 *   `onerror` callbacks fired asynchronously after `cancel()`, skip, or rate change.
 * - Refinement #2: 0-word illustration-only episodes settle immediately into
 *   non-speaking `idle` with `noticeKind: 'illustration-only'` (never hanging in
 *   `speaking` and never silently skipping past artwork).
 * - Guardrail #1: Completing the final speakable beat settles cleanly to `idle`
 *   and triggers `onEpisodeComplete` without forcing silent auto-advance.
 * - Guardrail #3: `stop()` and `destroy()` synchronously invoke
 *   `speechSynthesis.cancel()` and clear all sleep timers and voice listeners.
 * - Injectable `speechSynthesis`, `UtteranceCtor`, and timer functions for
 *   deterministic offline Node unit testing.
 */

import {
  VALID_TTS_RATES,
  DEFAULT_TTS_RATE,
} from '../db/settings-store.js';
import { createNativeTtsAdapter } from '../core/native-bridge.js';

export const TTS_STATUSES = Object.freeze({
  IDLE: 'idle',
  SPEAKING: 'speaking',
  PAUSED: 'paused',
  STOPPED: 'stopped',
  UNSUPPORTED: 'unsupported',
  ERROR: 'error',
});

export const SLEEP_TIMER_PRESETS = Object.freeze([0, 15, 30]);

const BENIGN_CANCEL_ERRORS = new Set(['canceled', 'cancelled', 'interrupted']);

/**
 * Extract clean raw narration text from a single paragraph record.
 * Returns `''` for non-prose beats (`hr`, `illustration`) so they are never spoken.
 * Never reads `paragraph.html` or Bionic Reading markup.
 *
 * @param {Record<string, any> | null | undefined} paragraph
 * @returns {string}
 */
export function prepareSpeakableText(paragraph) {
  if (!paragraph || typeof paragraph !== 'object') return '';
  if (paragraph.type === 'hr' || paragraph.type === 'illustration') {
    return '';
  }
  return String(paragraph.text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Return true when an episode contains zero speakable prose paragraphs
 * (e.g., cover pages, frontispieces, or illustration-only plates).
 *
 * @param {Array<Record<string, any>>} paragraphs
 * @returns {boolean}
 */
export function isIllustrationOnlyEpisode(paragraphs) {
  if (!Array.isArray(paragraphs) || paragraphs.length === 0) return false;
  return paragraphs.every((para) => prepareSpeakableText(para).length === 0);
}

/**
 * Find the first speakable paragraph index at or after `startIndex`, or `-1`.
 *
 * @param {Array<Record<string, any>>} paragraphs
 * @param {number} [startIndex]
 * @returns {number}
 */
export function findNextSpeakableIndex(paragraphs, startIndex = 0) {
  if (!Array.isArray(paragraphs) || paragraphs.length === 0) return -1;
  const from = Math.max(0, Number.isInteger(startIndex) ? startIndex : 0);
  for (let i = from; i < paragraphs.length; i += 1) {
    if (prepareSpeakableText(paragraphs[i]).length > 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Find the closest speakable paragraph index at or before `startIndex`, or `-1`.
 *
 * @param {Array<Record<string, any>>} paragraphs
 * @param {number} startIndex
 * @returns {number}
 */
export function findPrevSpeakableIndex(paragraphs, startIndex) {
  if (!Array.isArray(paragraphs) || paragraphs.length === 0) return -1;
  const from = Math.min(
    paragraphs.length - 1,
    Number.isInteger(startIndex) ? startIndex : paragraphs.length - 1
  );
  for (let i = from; i >= 0; i -= 1) {
    if (prepareSpeakableText(paragraphs[i]).length > 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Resolve the best available `SpeechSynthesisVoice` with clean fallback order:
 * 1. Exact saved `voiceURI` match
 * 2. Matching book language (preferring local offline voices first)
 * 3. Browser default voice (`voice.default === true`)
 * 4. First available voice, or `null` when voice list is empty
 *
 * @param {Array<any>} voices
 * @param {{ preferredUri?: string, lang?: string }} [options]
 */
export function resolvePreferredVoice(voices, { preferredUri = '', lang = '' } = {}) {
  if (!Array.isArray(voices) || voices.length === 0) return null;

  const trimmedUri = String(preferredUri || '').trim();
  if (trimmedUri) {
    const exact = voices.find((v) => v && v.voiceURI === trimmedUri);
    if (exact) return exact;
  }

  const normalizedLang = String(lang || '').trim().toLowerCase();
  if (normalizedLang) {
    const primary = normalizedLang.split(/[-_]/)[0];
    const exactLocal = voices.find(
      (v) => v?.localService && String(v.lang || '').toLowerCase() === normalizedLang
    );
    if (exactLocal) return exactLocal;

    const primaryLocal = voices.find(
      (v) =>
        v?.localService &&
        String(v.lang || '').toLowerCase().split(/[-_]/)[0] === primary
    );
    if (primaryLocal) return primaryLocal;

    const primaryAny = voices.find(
      (v) => String(v?.lang || '').toLowerCase().split(/[-_]/)[0] === primary
    );
    if (primaryAny) return primaryAny;
  }

  const defaultVoice = voices.find((v) => v && v.default);
  if (defaultVoice) return defaultVoice;

  return voices[0] || null;
}

function normalizeRate(rate) {
  return VALID_TTS_RATES.includes(rate) ? rate : DEFAULT_TTS_RATE;
}

function friendlyTtsErrorMessage(code) {
  switch (code) {
    case 'audio-busy':
      return 'Audio output is busy. Pause other audio and tap Play to retry.';
    case 'not-allowed':
      return 'Speech playback was blocked by the browser. Tap Play to start narration.';
    case 'network':
      return 'Selected remote voice requires a network connection. Choose a local voice for offline playback.';
    case 'language-unavailable':
    case 'voice-unavailable':
      return 'The selected voice is unavailable on this device. Switching back to the default voice may help.';
    default:
      return 'Speech synthesis could not read this paragraph. Tap Play to retry or skip to the next beat.';
  }
}

/**
 * Format remaining sleep timer seconds into `MM:SS`.
 * @param {number} seconds
 * @returns {string}
 */
export function formatCountdownSeconds(seconds) {
  const safe = Math.max(0, Math.ceil(Number(seconds) || 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

/**
 * @param {{
 *   speechSynthesis?: any,
 *   UtteranceCtor?: any,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   setIntervalFn?: typeof setInterval,
 *   clearIntervalFn?: typeof clearInterval,
 *   nowFn?: () => number,
 *   initialRate?: number,
 *   initialVoiceUri?: string,
 *   onStateChange?: (snap: Record<string, any>) => void,
 *   onBeatStart?: (index: number, paragraph: Record<string, any>) => void,
 *   onBeatEnd?: (index: number, paragraph: Record<string, any>) => void,
 *   onEpisodeComplete?: () => void,
 *   onSleepTimerExpired?: () => void,
 * }} [options]
 */
export function createTtsController(options = {}) {
  const hasExplicitSynth = Object.prototype.hasOwnProperty.call(options, 'speechSynthesis');
  const hasExplicitCtor = Object.prototype.hasOwnProperty.call(options, 'UtteranceCtor');

  let speechSynthesis = hasExplicitSynth
    ? options.speechSynthesis
    : typeof globalThis !== 'undefined'
      ? globalThis.speechSynthesis
      : null;
  let UtteranceCtor = hasExplicitCtor
    ? options.UtteranceCtor
    : typeof globalThis !== 'undefined'
      ? globalThis.SpeechSynthesisUtterance
      : null;

  const hasWebSpeech = Boolean(
    speechSynthesis &&
      typeof speechSynthesis.speak === 'function' &&
      typeof speechSynthesis.cancel === 'function' &&
      typeof UtteranceCtor === 'function'
  );
  if (!hasExplicitSynth && !hasExplicitCtor && !hasWebSpeech) {
    const nativeAdapter = createNativeTtsAdapter();
    if (nativeAdapter) {
      speechSynthesis = nativeAdapter.speechSynthesis;
      UtteranceCtor = nativeAdapter.UtteranceCtor;
    }
  }

  const {
    setTimeoutFn = (...args) => globalThis.setTimeout(...args),
    clearTimeoutFn = (id) => globalThis.clearTimeout(id),
    setIntervalFn = (...args) => globalThis.setInterval(...args),
    clearIntervalFn = (id) => globalThis.clearInterval(id),
    nowFn = () => Date.now(),
    initialRate = DEFAULT_TTS_RATE,
    initialVoiceUri = '',
    onStateChange = () => {},
    onBeatStart = () => {},
    onBeatEnd = () => {},
    onEpisodeComplete = () => {},
    onSleepTimerExpired = () => {},
  } = options;

  const supported = Boolean(
    speechSynthesis &&
      typeof speechSynthesis.speak === 'function' &&
      typeof speechSynthesis.cancel === 'function' &&
      typeof UtteranceCtor === 'function'
  );

  let destroyed = false;
  let speechSessionId = 0;

  let status = supported ? TTS_STATUSES.IDLE : TTS_STATUSES.UNSUPPORTED;
  /** @type {'illustration-only' | 'unsupported' | 'sleep-expired' | null} */
  let noticeKind = supported ? null : 'unsupported';
  /** @type {string | null} */
  let errorMessage = null;

  /** @type {Array<Record<string, any>>} */
  let paragraphs = [];
  let bookLang = '';
  let currentIndex = 0;

  let rate = normalizeRate(initialRate);
  let preferredVoiceUri = String(initialVoiceUri || '').trim();
  /** @type {Array<any>} */
  let voices = [];

  let sleepMinutes = 0;
  let sleepExpiresAt = 0;
  let sleepRemainingSeconds = 0;
  let sleepTimeoutId = null;
  let sleepIntervalId = null;

  // Retain active utterance reference while speaking so Chromium does not GC callbacks
  let activeUtterance = null;
  let voicesListenerAttached = false;

  function sortVoices(list) {
    return [...list]
      .filter((v) => v && typeof v.name === 'string')
      .sort((a, b) => {
        if (Boolean(a.localService) !== Boolean(b.localService)) {
          return a.localService ? -1 : 1;
        }
        if (Boolean(a.default) !== Boolean(b.default)) {
          return a.default ? -1 : 1;
        }
        return String(a.name).localeCompare(String(b.name));
      });
  }

  function refreshVoices({ emit = true } = {}) {
    if (!supported || typeof speechSynthesis.getVoices !== 'function') {
      voices = [];
      return voices;
    }
    try {
      const raw = speechSynthesis.getVoices();
      voices = Array.isArray(raw) ? sortVoices(raw) : [];
    } catch {
      voices = [];
    }
    if (emit && !destroyed) {
      emitState();
    }
    return voices;
  }

  const handleVoicesChanged = () => {
    if (destroyed) return;
    refreshVoices({ emit: true });
  };

  if (supported) {
    refreshVoices({ emit: false });
    if (typeof speechSynthesis.addEventListener === 'function') {
      speechSynthesis.addEventListener('voiceschanged', handleVoicesChanged);
      voicesListenerAttached = true;
    }
  }

  function clearSleepTimers() {
    if (sleepTimeoutId !== null) {
      clearTimeoutFn(sleepTimeoutId);
      sleepTimeoutId = null;
    }
    if (sleepIntervalId !== null) {
      clearIntervalFn(sleepIntervalId);
      sleepIntervalId = null;
    }
    sleepMinutes = 0;
    sleepExpiresAt = 0;
    sleepRemainingSeconds = 0;
  }

  function cancelSpeechSync() {
    speechSessionId += 1;
    activeUtterance = null;
    if (supported) {
      try {
        speechSynthesis.cancel();
      } catch {
        // Ignore browser cancel errors during teardown
      }
    }
  }

  function getSnapshot() {
    const activeVoice = resolvePreferredVoice(voices, {
      preferredUri: preferredVoiceUri,
      lang: bookLang,
    });
    return Object.freeze({
      supported,
      status,
      noticeKind,
      errorMessage,
      speechSessionId,
      currentIndex,
      totalBeats: paragraphs.length,
      isIllustrationOnly: isIllustrationOnlyEpisode(paragraphs),
      rate,
      preferredVoiceUri,
      resolvedVoiceUri: activeVoice?.voiceURI || '',
      resolvedVoiceName: activeVoice?.name || 'Browser Default',
      voices: Object.freeze([...voices]),
      sleepMinutes,
      sleepRemainingSeconds,
    });
  }

  function emitState() {
    if (destroyed) return getSnapshot();
    const snap = getSnapshot();
    onStateChange(snap);
    return snap;
  }

  function speakIndex(index) {
    if (destroyed) return false;
    if (!supported) {
      status = TTS_STATUSES.UNSUPPORTED;
      noticeKind = 'unsupported';
      emitState();
      return false;
    }
    if (isIllustrationOnlyEpisode(paragraphs)) {
      // Refinement #2: settle cleanly into non-speaking idle state
      cancelSpeechSync();
      status = TTS_STATUSES.IDLE;
      noticeKind = 'illustration-only';
      errorMessage = null;
      emitState();
      return false;
    }

    const speakableIdx = findNextSpeakableIndex(paragraphs, index);
    if (speakableIdx === -1) {
      cancelSpeechSync();
      status = TTS_STATUSES.IDLE;
      noticeKind = null;
      errorMessage = null;
      emitState();
      onEpisodeComplete();
      return false;
    }

    const para = paragraphs[speakableIdx];
    const text = prepareSpeakableText(para);
    if (!text) return false;

    // Synchronously invalidate previous session & cancel any lingering browser queue
    cancelSpeechSync();
    const mySession = speechSessionId;

    let utt;
    try {
      utt = new UtteranceCtor(text);
    } catch {
      status = TTS_STATUSES.ERROR;
      errorMessage = friendlyTtsErrorMessage('synthesis-failed');
      emitState();
      return false;
    }

    utt.rate = rate;
    const voice = resolvePreferredVoice(voices, {
      preferredUri: preferredVoiceUri,
      lang: bookLang,
    });
    if (voice) {
      utt.voice = voice;
      if (voice.lang) utt.lang = voice.lang;
    } else if (bookLang) {
      utt.lang = bookLang;
    }

    activeUtterance = utt;
    currentIndex = speakableIdx;
    status = TTS_STATUSES.SPEAKING;
    noticeKind = null;
    errorMessage = null;

    utt.onstart = () => {
      if (destroyed || mySession !== speechSessionId) return;
      status = TTS_STATUSES.SPEAKING;
      errorMessage = null;
      emitState();
    };

    utt.onpause = () => {
      if (destroyed || mySession !== speechSessionId) return;
      status = TTS_STATUSES.PAUSED;
      emitState();
    };

    utt.onresume = () => {
      if (destroyed || mySession !== speechSessionId) return;
      status = TTS_STATUSES.SPEAKING;
      emitState();
    };

    utt.onend = () => {
      if (destroyed || mySession !== speechSessionId) return;
      activeUtterance = null;
      onBeatEnd(speakableIdx, para);

      // Guardrail #1: chain strictly one paragraph at a time; settle cleanly on final beat
      const nextIdx = findNextSpeakableIndex(paragraphs, speakableIdx + 1);
      if (nextIdx !== -1) {
        speakIndex(nextIdx);
      } else {
        speechSessionId += 1;
        status = TTS_STATUSES.IDLE;
        noticeKind = null;
        errorMessage = null;
        emitState();
        onEpisodeComplete();
      }
    };

    utt.onerror = (event) => {
      if (destroyed || mySession !== speechSessionId) return;
      const errCode = String(event?.error || 'synthesis-failed').toLowerCase();
      if (BENIGN_CANCEL_ERRORS.has(errCode)) {
        activeUtterance = null;
        return;
      }
      activeUtterance = null;
      status = TTS_STATUSES.ERROR;
      errorMessage = friendlyTtsErrorMessage(errCode);
      emitState();
    };

    onBeatStart(speakableIdx, para);
    emitState();

    try {
      speechSynthesis.speak(utt);
      return true;
    } catch {
      if (mySession !== speechSessionId) return false;
      activeUtterance = null;
      status = TTS_STATUSES.ERROR;
      errorMessage = friendlyTtsErrorMessage('synthesis-failed');
      emitState();
      return false;
    }
  }

  function loadEpisode(nextParagraphs, { startIndex = 0, lang = '' } = {}) {
    // Guardrail #3: synchronously cancel any active speech & sleep timers on episode change
    cancelSpeechSync();
    clearSleepTimers();

    paragraphs = Array.isArray(nextParagraphs) ? [...nextParagraphs] : [];
    bookLang = String(lang || '').trim();
    const maxIdx = Math.max(0, paragraphs.length - 1);
    currentIndex = Math.max(0, Math.min(maxIdx, Number.isInteger(startIndex) ? startIndex : 0));
    errorMessage = null;

    if (!supported) {
      status = TTS_STATUSES.UNSUPPORTED;
      noticeKind = 'unsupported';
    } else if (isIllustrationOnlyEpisode(paragraphs)) {
      // Refinement #2: 0-word illustration-only episode settles cleanly in non-speaking idle state
      status = TTS_STATUSES.IDLE;
      noticeKind = 'illustration-only';
    } else {
      status = TTS_STATUSES.IDLE;
      noticeKind = null;
    }

    return emitState();
  }

  function play(fromIndex = currentIndex) {
    if (destroyed) return false;
    if (!supported) {
      status = TTS_STATUSES.UNSUPPORTED;
      noticeKind = 'unsupported';
      emitState();
      return false;
    }
    if (isIllustrationOnlyEpisode(paragraphs)) {
      cancelSpeechSync();
      status = TTS_STATUSES.IDLE;
      noticeKind = 'illustration-only';
      errorMessage = null;
      emitState();
      return false;
    }
    if (
      status === TTS_STATUSES.PAUSED &&
      fromIndex === currentIndex &&
      activeUtterance
    ) {
      return resume();
    }
    return speakIndex(fromIndex);
  }

  function pause() {
    if (destroyed || !supported || status !== TTS_STATUSES.SPEAKING) return false;
    const canNativeResume = typeof speechSynthesis.resume === 'function';
    if (!canNativeResume) {
      speechSessionId += 1;
      activeUtterance = null;
    }
    try {
      if (typeof speechSynthesis.pause === 'function') {
        speechSynthesis.pause();
      }
    } catch {
      // Fall back to paused state even if browser pause is quirky
    }
    status = TTS_STATUSES.PAUSED;
    emitState();
    return true;
  }

  function resume() {
    if (destroyed || !supported || status !== TTS_STATUSES.PAUSED) return false;
    if (activeUtterance && typeof speechSynthesis.resume === 'function') {
      try {
        speechSynthesis.resume();
        status = TTS_STATUSES.SPEAKING;
        emitState();
        return true;
      } catch {
        // Fall through to cleanly re-speak current beat
      }
    }
    return speakIndex(currentIndex);
  }

  /**
   * Guardrail #3: Synchronously cancel browser speech synthesis and clear sleep timers.
   */
  function stop({ preserveNotice = false } = {}) {
    cancelSpeechSync();
    clearSleepTimers();
    errorMessage = null;
    if (!supported) {
      status = TTS_STATUSES.UNSUPPORTED;
      noticeKind = 'unsupported';
    } else if (isIllustrationOnlyEpisode(paragraphs)) {
      status = TTS_STATUSES.IDLE;
      noticeKind = 'illustration-only';
    } else {
      status = TTS_STATUSES.STOPPED;
      if (!preserveNotice) {
        noticeKind = null;
      }
    }
    return emitState();
  }

  function jumpToBeat(targetIndex, { autoPlayIfSpeaking = true } = {}) {
    if (destroyed || paragraphs.length === 0) return false;
    const clamped = Math.max(0, Math.min(paragraphs.length - 1, targetIndex));
    const wasSpeaking = status === TTS_STATUSES.SPEAKING;

    if (isIllustrationOnlyEpisode(paragraphs)) {
      currentIndex = clamped;
      status = supported ? TTS_STATUSES.IDLE : TTS_STATUSES.UNSUPPORTED;
      noticeKind = supported ? 'illustration-only' : 'unsupported';
      onBeatStart(clamped, paragraphs[clamped]);
      emitState();
      return false;
    }

    if (wasSpeaking && autoPlayIfSpeaking) {
      return speakIndex(clamped);
    }

    if (status === TTS_STATUSES.PAUSED) {
      cancelSpeechSync();
      status = TTS_STATUSES.STOPPED;
    }
    currentIndex = clamped;
    errorMessage = null;
    onBeatStart(clamped, paragraphs[clamped]);
    emitState();
    return true;
  }

  function nextBeat() {
    if (paragraphs.length === 0) return false;
    const nextIdx = findNextSpeakableIndex(paragraphs, currentIndex + 1);
    if (nextIdx === -1) {
      // Reached past final speakable beat
      cancelSpeechSync();
      status = supported ? TTS_STATUSES.IDLE : TTS_STATUSES.UNSUPPORTED;
      emitState();
      onEpisodeComplete();
      return false;
    }
    return jumpToBeat(nextIdx, { autoPlayIfSpeaking: true });
  }

  function prevBeat() {
    if (paragraphs.length === 0) return false;
    const prevIdx = findPrevSpeakableIndex(paragraphs, currentIndex - 1);
    if (prevIdx === -1) return false;
    return jumpToBeat(prevIdx, { autoPlayIfSpeaking: true });
  }

  function setRate(nextRate) {
    const validated = normalizeRate(nextRate);
    if (validated === rate) return getSnapshot();
    rate = validated;
    if (status === TTS_STATUSES.SPEAKING) {
      speakIndex(currentIndex);
      return getSnapshot();
    }
    if (status === TTS_STATUSES.PAUSED) {
      // Cancel stale paused utterance at old rate so Resume uses the new rate
      cancelSpeechSync();
      status = TTS_STATUSES.STOPPED;
    }
    return emitState();
  }

  function setVoiceUri(nextUri) {
    const cleaned = String(nextUri || '').trim();
    if (cleaned === preferredVoiceUri) return getSnapshot();
    preferredVoiceUri = cleaned;
    if (status === TTS_STATUSES.SPEAKING) {
      speakIndex(currentIndex);
      return getSnapshot();
    }
    if (status === TTS_STATUSES.PAUSED) {
      cancelSpeechSync();
      status = TTS_STATUSES.STOPPED;
    }
    return emitState();
  }

  function setSleepTimer(minutes) {
    clearSleepTimers();
    const mins = Number(minutes);
    if (!Number.isFinite(mins) || mins <= 0) {
      if (noticeKind === 'sleep-expired') noticeKind = null;
      return emitState();
    }

    const durationMs = Math.round(mins * 60 * 1000);
    sleepMinutes = mins;
    sleepExpiresAt = nowFn() + durationMs;
    sleepRemainingSeconds = Math.max(1, Math.ceil(durationMs / 1000));
    if (noticeKind === 'sleep-expired') noticeKind = null;

    sleepIntervalId = setIntervalFn(() => {
      if (destroyed) return;
      const remMs = Math.max(0, sleepExpiresAt - nowFn());
      sleepRemainingSeconds = Math.ceil(remMs / 1000);
      emitState();
    }, 1000);

    sleepTimeoutId = setTimeoutFn(() => {
      if (destroyed) return;
      cancelSpeechSync();
      clearSleepTimers();
      status = supported ? TTS_STATUSES.STOPPED : TTS_STATUSES.UNSUPPORTED;
      noticeKind = 'sleep-expired';
      errorMessage = null;
      emitState();
      onSleepTimerExpired();
    }, durationMs);

    return emitState();
  }

  function destroy() {
    if (destroyed) return;
    // Guardrail #3: synchronous teardown before marking destroyed
    cancelSpeechSync();
    clearSleepTimers();
    if (voicesListenerAttached && typeof speechSynthesis?.removeEventListener === 'function') {
      speechSynthesis.removeEventListener('voiceschanged', handleVoicesChanged);
      voicesListenerAttached = false;
    }
    destroyed = true;
    paragraphs = [];
  }

  return Object.freeze({
    getState: getSnapshot,
    getVoices: () => [...voices],
    refreshVoices,
    loadEpisode,
    play,
    pause,
    resume,
    stop,
    jumpToBeat,
    nextBeat,
    prevBeat,
    setRate,
    setVoiceUri,
    setSleepTimer,
    destroy,
  });
}
