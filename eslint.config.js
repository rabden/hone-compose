import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist', 'src/components/dither-kit', 'tests/e2e/node_modules', 'tests/e2e/.out']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
    },
  },
  {
    // Editor fixtures expose module-level handles to the harness on purpose.
    files: ['tests/e2e/**/*.{ts,tsx}'],
    rules: {
      'react-hooks/globals': 'off',
      'react-refresh/only-export-components': 'off',
    },
  },
])
