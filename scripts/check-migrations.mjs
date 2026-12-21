import { readdirSync, readFileSync } from 'node:fs';
import { migrationProblems } from './lib/migrations.mjs';

const names = readdirSync('migrations').filter((name) => name !== '.gitkeep');
const problems = names.flatMap((name) => migrationProblems(name, readFileSync(`migrations/${name}`, 'utf8')));

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log(`${names.length} migrations, all named and with a reversal note.`);
