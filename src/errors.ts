export class InvalidDocumentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export class UpstreamServiceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
  }
}
