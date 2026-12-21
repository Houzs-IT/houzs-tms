import tseslint from 'typescript-eslint';
import { houzsPlugin } from './scripts/eslint/houzs-plugin.mjs';

export default tseslint.config(
  { ignores: ['node_modules/**', '.wrangler/**', 'coverage/**', 'worker-configuration.d.ts'] },
  {
    files: ['src/**/*.ts', 'test/**/*.ts', 'vitest.config.ts'],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: { houzs: houzsPlugin },
    rules: {
      'no-restricted-syntax': [
        'error',
        { selector: 'TSAsExpression > TSNeverKeyword', message: '`as never` turns off the check that was about to help. Type the value instead.' },
      ],
      'houzs/no-prose-comments': 'error',
      'houzs/no-imperative-timers': 'error',
      'houzs/no-abbreviated-names': 'error',
    },
  },
  {
    files: ['scripts/**/*.mjs', 'eslint.config.mjs'],
    plugins: { houzs: houzsPlugin },
    rules: { 'houzs/no-prose-comments': 'error', 'houzs/no-imperative-timers': 'error' },
  },
);
