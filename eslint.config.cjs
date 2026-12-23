const { FlatCompat } = require('@eslint/eslintrc');

const compat = new FlatCompat({ baseDirectory: __dirname });

module.exports = [
  // Airbnb Base still exposes a legacy config. Keep its existing rules.
  ...compat.config({
    env: {
      commonjs: true,
      node: true,
      mocha: true,
    },
    extends: ['airbnb-base'],
    parserOptions: {
      ecmaVersion: 'latest',
    },
    rules: {
      'max-len': ['error', {
        code: 300,
        ignoreUrls: true,
        ignoreTrailingComments: true,
      }],
      'no-console': 'off',
      'default-param-last': 'off',
      'import/extensions': ['error', 'never'],
      'linebreak-style': ['error', 'windows'],
      'no-unused-vars': ['error', {
        vars: 'all',
        args: 'after-used',
        ignoreRestSiblings: true,
        caughtErrors: 'none',
      }],
    },
  }),
  {
    linterOptions: { reportUnusedDisableDirectives: 'off' },
  },
  {
    files: ['eslint.config.cjs'],
    rules: { 'import/no-extraneous-dependencies': ['error', { devDependencies: true }] },
  },
];
