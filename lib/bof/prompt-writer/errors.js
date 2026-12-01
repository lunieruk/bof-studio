// Errors the prompt writer raises. The route turns these into
// { detail, error, code } with the status below. `detail` is plain English for Haris.

export class WriterError extends Error {
  constructor(code, message, status = 502, extra = {}) {
    super(message);
    this.name = 'WriterError';
    this.code = code;
    this.status = status;
    this.extra = extra; // e.g. { raw } on bad_format; never keys or headers
  }
}
