export const MAX_LINES = 2000;

export const EXEMPT = new Set(['package-lock.json']);

export function lineCount(text) {
  if (text === '') return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

export function oversized(files) {
  return files
    .filter(({ path }) => !EXEMPT.has(path))
    .map(({ path, text }) => ({ path, lines: lineCount(text) }))
    .filter(({ lines }) => lines > MAX_LINES);
}
