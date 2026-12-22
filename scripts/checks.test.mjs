import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { lineCount, MAX_LINES, oversized } from './lib/file-size.mjs';
import { migrationProblems } from './lib/migrations.mjs';

const lines = (n) => 'x\n'.repeat(n);

describe('file size', () => {
  it('counts lines with and without a final newline', () => {
    assert.equal(lineCount(''), 0);
    assert.equal(lineCount('a'), 1);
    assert.equal(lineCount('a\nb\n'), 2);
  });

  it('allows exactly the limit and refuses one more', () => {
    assert.deepEqual(oversized([{ path: 'src/a.ts', text: lines(MAX_LINES) }]), []);
    assert.deepEqual(oversized([{ path: 'src/a.ts', text: lines(MAX_LINES + 1) }]), [{ path: 'src/a.ts', lines: MAX_LINES + 1 }]);
  });

  it('skips the lock file', () => {
    assert.deepEqual(oversized([{ path: 'package-lock.json', text: lines(MAX_LINES + 1) }]), []);
  });
});

describe('migrations', () => {
  const good = '20261221T1600_add_courier_columns.sql';

  it('accepts a reversal block or an irreversible reason', () => {
    assert.deepEqual(migrationProblems(good, '-- REVERSAL:\n--   DROP COLUMN x;\nALTER TABLE t ADD x int;'), []);
    assert.deepEqual(migrationProblems(good, '-- IRREVERSIBLE - data is rewritten\nUPDATE t SET x = 1;'), []);
  });

  it('refuses a migration with neither', () => {
    assert.equal(migrationProblems(good, 'ALTER TABLE t ADD x int;').length, 1);
    assert.equal(migrationProblems(good, '-- IRREVERSIBLE -\nUPDATE t;').length, 1);
  });

  it('refuses a badly named file', () => {
    const text = '-- REVERSAL:\n--   DROP TABLE t;\n';
    assert.equal(migrationProblems('add_columns.sql', text).length, 1);
    assert.equal(migrationProblems('20261221_add.sql', text).length, 1);
  });

  for (const [ending, newline] of [['LF', '\n'], ['CRLF', '\r\n']]) {
    const problems = (...lines) => migrationProblems(good, lines.join(newline));
    const sql = 'CREATE TABLE t (id int);';

    it(`refuses a reversal with a gap before more comment lines (${ending})`, () => {
      const cutShort = [
        ['-- REVERSAL:', '--   DROP TABLE a;', '', '--   DROP TABLE b;', '', sql],
        ['-- REVERSAL:', '--   DROP TABLE a;', '  ', '', '  --   DROP TABLE b;', sql],
        ['-- REVERSAL:', '', '--   DROP TABLE a;', sql],
      ];
      for (const lines of cutShort) {
        const found = problems(...lines);
        assert.equal(found.length, 1, lines.join('|'));
        assert.match(found[0], new RegExp(`^${good}: .*blank line`));
      }
    });

    it(`refuses a second reversal, which would never run (${ending})`, () => {
      const twoBlocks = [
        ['-- REVERSAL:', '--   DROP TABLE a;', sql, '', '-- REVERSAL:', '--   DROP TABLE b;', sql],
        ['-- REVERSAL:', '--   DROP TABLE a;', '-- REVERSAL:', '--   DROP TABLE b;', sql],
        ['-- REVERSAL: DROP TABLE a;', sql, '-- REVERSAL: DROP TABLE b;', sql],
      ];
      for (const lines of twoBlocks) {
        const found = problems(...lines);
        assert.equal(found.length, 1, lines.join('|'));
        assert.match(found[0], new RegExp(`^${good}: .*more than one`));
      }
    });

    it(`refuses a reversal that holds no SQL (${ending})`, () => {
      const withoutSql = [
        ['-- REVERSAL:', sql],
        ['-- REVERSAL:', '--', '', sql],
        ['-- REVERSAL:', '--   Drop the table by hand.', sql],
        ['-- REVERSAL: only adds a table', '--   -- DROP TABLE t;', sql],
      ];
      for (const lines of withoutSql) {
        const found = problems(...lines);
        assert.equal(found.length, 1, lines.join('|'));
        assert.match(found[0], new RegExp(`^${good}: .*no SQL`));
      }
    });

    it(`accepts a whole reversal, and an irreversible file without one (${ending})`, () => {
      const fine = [
        ['-- What it does.', '', '-- Loses rows.', '-- REVERSAL:', '--   DROP TABLE a;', '--', '--   ALTER TABLE b', '--     DROP COLUMN c;', '', sql, '', '-- A note between statements.', sql],
        ['-- REVERSAL: DROP TABLE t;', sql],
        ['-- REVERSAL:', '--   drop table t;', sql],
        ['-- IRREVERSIBLE - rows are rewritten', '', '-- A note.', 'UPDATE t SET x = 1;'],
        ['-- IRREVERSIBLE - rows are rewritten', '-- REVERSAL:', '', '-- A note.', 'UPDATE t SET x = 1;'],
      ];
      for (const lines of fine) assert.deepEqual(problems(...lines), [], lines.join('|'));
    });
  }
});
