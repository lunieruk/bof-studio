// Shared by providers.js and the route adapters so they can throw the same error without
// importing each other.
export class ProviderError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}
