export type ErrorKind = 'auth' | 'validation' | 'api' | 'network' | 'units' | 'timeout' | 'rate_limited' | 'not_supported';

export class OnshapeError extends Error {
  constructor(
    public kind: ErrorKind,
    message: string,
    public cause?: unknown,
    public suggestion?: string,
  ) {
    super(message);
    this.name = 'OnshapeError';
  }
  toJSON() {
    return { kind: this.kind, message: this.message, cause: this.cause, suggestion: this.suggestion };
  }
}

export function err(kind: ErrorKind, message: string, cause?: unknown, suggestion?: string): OnshapeError {
  return new OnshapeError(kind, message, cause, suggestion);
}

export function formatForClient(e: unknown): { error: string; suggestion?: string; kind?: string } {
  if (e instanceof OnshapeError) {
    const out: { error: string; suggestion?: string; kind: string } = { error: e.message, kind: e.kind };
    if (e.suggestion) out.suggestion = e.suggestion;
    return out;
  }
  if (e instanceof Error) return { error: e.message, kind: 'unknown' };
  return { error: String(e), kind: 'unknown' };
}
