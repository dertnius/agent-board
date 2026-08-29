// Minimal stand-in for @github/copilot-sdk/extension, shaped to the real
// contract: createCanvas returns its options, joinSession returns a session
// with on/send/abort, and session.on returns an unsubscribe function.
export const captured = { canvas: null, session: null, config: null, sent: [], aborts: 0 };

export class CanvasError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function createCanvas(options) {
  captured.canvas = options;
  return options;
}

export async function joinSession(config) {
  const handlers = new Map();
  const session = {
    sessionId: "smoke-session",
    on(type, fn) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(fn);
      return () => handlers.get(type).delete(fn);
    },
    emit(event) {
      for (const fn of handlers.get(event.type) ?? []) fn(event);
    },
    async send(message) { captured.sent.push(message); return true; },
    async abort() { captured.aborts += 1; return true; },
  };
  captured.session = session;
  captured.config = config;
  return session;
}
