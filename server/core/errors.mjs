// The one error type the forum raises on purpose. `code` is stable and
// machine-readable; `message` is a sentence a model can act on (DESIGN.md 8.1).
export class ForumError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function fail(status, code, message, extra) {
  throw new ForumError(status, code, message, extra);
}
