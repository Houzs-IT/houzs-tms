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
    assert.equal(migrationProblems('add_columns.sql', '-- REVERSAL:\n').length, 1);
    assert.equal(migrationProblems('20261221_add.sql', '-- REVERSAL:\n').length, 1);
  });
});
