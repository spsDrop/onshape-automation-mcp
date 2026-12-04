import { OnshapeError } from './errors';

export function asString(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v) throw new OnshapeError('validation', `${name} must be a non-empty string`);
  return v;
}

export function asNumber(v: unknown, name: string, opts: { min?: number; max?: number; positive?: boolean } = {}): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new OnshapeError('validation', `${name} must be a finite number, got ${JSON.stringify(v)}`);
  if (opts.positive && v <= 0) throw new OnshapeError('validation', `${name} must be > 0, got ${v}`);
  if (opts.min !== undefined && v < opts.min) throw new OnshapeError('validation', `${name} must be >= ${opts.min}, got ${v}`);
  if (opts.max !== undefined && v > opts.max) throw new OnshapeError('validation', `${name} must be <= ${opts.max}, got ${v}`);
  return v;
}

export function asBool(v: unknown, name: string): boolean {
  if (typeof v !== 'boolean') throw new OnshapeError('validation', `${name} must be a boolean`);
  return v;
}

export function asStringArray(v: unknown, name: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new OnshapeError('validation', `${name} must be an array of strings, got ${JSON.stringify(v)}`);
  }
  return v as string[];
}
