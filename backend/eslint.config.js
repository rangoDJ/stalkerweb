import js from '@eslint/js'

export default [
  js.configs.recommended,
  {
    ignores: ['node_modules', 'dist', 'eslint.config.js', 'vitest.config.js', 'tests/**'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: {
        console: 'readonly',
        process: 'readonly',
        Buffer: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        __dirname: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        require: 'readonly',
        module: 'readonly',
        exports: 'readonly',
        AbortController: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-console': 'off',
      'no-empty': ['warn', { allowEmptyCatch: true }],
    },
  },
  {
    files: ['tests/**'],
    languageOptions: {
      sourceType: 'module',
      globals: {
        Buffer: 'readonly', URL: 'readonly', fetch: 'readonly',
        process: 'readonly', setTimeout: 'readonly',
      },
    },
  },
]
