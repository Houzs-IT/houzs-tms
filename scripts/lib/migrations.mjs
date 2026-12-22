export const NAME = /^\d{8}T\d{4}_[a-z0-9_]+\.sql$/;
export const IRREVERSIBLE = /^-- IRREVERSIBLE - \S/m;

const REVERSAL_START = '-- REVERSAL:';
const NOTE_INSIDE_SQL = /--.*$|\/\*[\s\S]*?\*\//gm;
const SQL_STATEMENT =
  /^\s*(?:ALTER|CALL|COMMENT|CREATE|DELETE|DO|DROP|GRANT|INSERT|LOCK|MERGE|REASSIGN|REFRESH|RESET|REVOKE|SELECT|SET|TRUNCATE|UPDATE|WITH)\b[^;]*;/im;

/** The first REVERSAL block of a migration as SQL, whether comment lines after a gap would be left out of it, and whether another block follows. Null if there is no block. */
export function readReversal(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(REVERSAL_START));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => !line.startsWith('--'));
  const block = end === -1 ? rest : rest.slice(0, end);
  const nextLine = rest.slice(block.length).find((line) => line.trim() !== '');
  return {
    sql: [lines[start].slice(REVERSAL_START.length), ...block.map((line) => line.slice(2))].join('\n').trim(),
    isCutShort: nextLine !== undefined && /^\s*(?:--|\/\*)/.test(nextLine),
    hasAnotherBlock: rest.some((line) => line.startsWith(REVERSAL_START)),
  };
}

function reversalProblem(text) {
  if (IRREVERSIBLE.test(text)) return null;
  const reversal = readReversal(text);
  if (reversal === null) return 'needs a "-- REVERSAL:" block, or "-- IRREVERSIBLE - <why>"';
  if (reversal.hasAnotherBlock) {
    return 'has more than one "-- REVERSAL:" line, and only the first block would run. Put all the statements that undo the migration in one block';
  }
  if (reversal.isCutShort) {
    return 'the REVERSAL block stops at its first blank line, and there are more comment lines after it. Start every line of the block with "--" and leave no gap, or move the other notes above "-- REVERSAL:"';
  }
  if (!SQL_STATEMENT.test(reversal.sql.replace(NOTE_INSIDE_SQL, ''))) {
    return 'the REVERSAL block holds no SQL. Write the statements that undo the migration, each ending with ";", or use "-- IRREVERSIBLE - <why>"';
  }
  return null;
}

export function migrationProblems(name, text) {
  const problems = [];
  if (!NAME.test(name)) problems.push(`${name}: name must look like YYYYMMDDTHHMM_what_it_does.sql`);
  const problem = reversalProblem(text);
  if (problem !== null) problems.push(`${name}: ${problem}`);
  return problems;
}
