import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { MAX_LINES, oversized } from './lib/file-size.mjs';

const paths = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const files = paths.map((path) => ({ path, text: readFileSync(path, 'utf8') }));
const tooLong = oversized(files);

if (tooLong.length > 0) {
  for (const { path, lines } of tooLong) console.error(`${path}: ${lines} lines, the limit is ${MAX_LINES}. Split it.`);
  process.exit(1);
}
console.log(`${files.length} files, none over ${MAX_LINES} lines.`);
