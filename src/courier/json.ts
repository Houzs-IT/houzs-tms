/** The parsed JSON, or null when the text is not JSON. */
export function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** An object from JSON whose fields are not checked yet. */
export type JsonRecord = Record<string, unknown>;

export const isRecord = (value: unknown): value is JsonRecord => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The objects in a list. Anything that is not a list of objects gives none. */
export const recordsIn = (value: unknown): JsonRecord[] => (Array.isArray(value) ? value.filter((entry: unknown) => isRecord(entry)) : []);

/** A text or number field as text. Missing and empty are null. */
export function textOf(value: unknown): string | null {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value !== '' ? value : null;
}

/** An `https` address, or null for anything else. People open it, so no other kind is let through. */
export function httpsUrlOf(value: unknown): string | null {
  const url = URL.parse(textOf(value) ?? '');
  return url?.protocol === 'https:' ? url.href : null;
}

/** A number field, also when it was sent as text. Missing and unreadable are null. */
export function numberOf(value: unknown): number | null {
  const text = textOf(value);
  const number = text === null ? NaN : Number(text);
  return Number.isFinite(number) ? number : null;
}
