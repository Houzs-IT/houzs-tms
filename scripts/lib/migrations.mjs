export const NAME = /^\d{8}T\d{4}_[a-z0-9_]+\.sql$/;
export const REVERSAL = /^-- REVERSAL:/m;
export const IRREVERSIBLE = /^-- IRREVERSIBLE - \S/m;

export function migrationProblems(name, text) {
  const problems = [];
  if (!NAME.test(name)) problems.push(`${name}: name must look like YYYYMMDDTHHMM_what_it_does.sql`);
  if (!REVERSAL.test(text) && !IRREVERSIBLE.test(text)) {
    problems.push(`${name}: needs a "-- REVERSAL:" block, or "-- IRREVERSIBLE - <why>"`);
  }
  return problems;
}
