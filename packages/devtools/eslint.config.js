const js = require('@eslint/js');
const globals = require('globals');
const reactCompiler = require('eslint-plugin-react-compiler');
const reactHooks = require('eslint-plugin-react-hooks');
// eslint-plugin-react-refresh v0.5 is ESM-only, so `require()` yields the module namespace and the plugin lives on the `default` export.
const reactRefresh = require('eslint-plugin-react-refresh').default;
const tseslint = require('typescript-eslint');
const orderImports = require('./eslint-rules/order-imports');

module.exports = tseslint.config(
  { ignores: ['dist'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        tsconfigRootDir: __dirname,
      },
    },
    plugins: {
      'react-compiler': reactCompiler,
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
      'order-imports': { rules: { 'order-imports': orderImports } },
    },
    rules: {
      ...reactCompiler.configs.recommended.rules,
      ...reactHooks.configs.recommended.rules,
      'react-hooks/preserve-manual-memoization': 'off',
      'react-hooks/set-state-in-effect': 'off',
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      '@typescript-eslint/no-explicit-any': 'off',
      'order-imports/order-imports': 'error',
    },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: __dirname
      }
    }
  }
);
