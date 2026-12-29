/**
 * Lightweight pub/sub event bus for decoupled module communication.
 */
export function createEventBus() {
  /** @type {Map<string, Set<(payload: any) => void>>} */
  const listeners = new Map();

  /**
   * Subscribe to an event name.
   * @param {string} eventName
   * @param {(payload: any) => void} handler
   * @returns {() => void} Unsubscribe function
   */
  function on(eventName, handler) {
    if (typeof eventName !== 'string' || typeof handler !== 'function') {
      throw new TypeError('EventBus.on requires a string eventName and function handler.');
    }
    let set = listeners.get(eventName);
    if (!set) {
      set = new Set();
      listeners.set(eventName, set);
    }
    set.add(handler);
    return () => off(eventName, handler);
  }

  /**
   * Unsubscribe a handler from an event name.
   * @param {string} eventName
   * @param {(payload: any) => void} handler
   */
  function off(eventName, handler) {
    const set = listeners.get(eventName);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) {
      listeners.delete(eventName);
    }
  }

  /**
   * Emit an event synchronously to all registered listeners.
   * Listener exceptions are isolated so one failure does not break siblings.
   * @param {string} eventName
   * @param {any} [payload]
   */
  function emit(eventName, payload) {
    const set = listeners.get(eventName);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        handler(payload);
      } catch (error) {
        console.error(`[EventBus] Unhandled listener error for "${eventName}":`, error);
      }
    }
  }

  return Object.freeze({ on, off, emit });
}
