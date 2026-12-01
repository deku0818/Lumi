import parser from '@typescript-eslint/parser'
import hooks from 'eslint-plugin-react-hooks'
import eventPayloads from './lint/event-payloads.mjs'
import { mainProcessFiles, noSyncChildProcess } from './lint/main-process.mjs'
import rpcParams from './lint/rpc-params.mjs'

export default [
  {
    plugins: { lumi: { rules: {
      'rpc-params': rpcParams,
      'event-payloads': eventPayloads,
      'no-sync-child-process': noSyncChildProcess,
    } } },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: { parser },
    plugins: { 'react-hooks': hooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/components/ui/dropdown-menu.tsx'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [{ name: 'radix-ui', importNames: ['DropdownMenu'], message: 'Import from @/components/ui/dropdown-menu.' }],
        patterns: [{ group: ['@radix-ui/react-dropdown-menu', '@radix-ui/react-dropdown-menu/*'], message: 'Import from @/components/ui/dropdown-menu.' }],
      }],
    },
  },
  {
    files: ['src/types.ts', 'src/gateway.ts'],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
  },
  { files: ['src/gateway.ts'], rules: { 'lumi/rpc-params': 'error' } },
  { files: ['src/types.ts'], rules: { 'lumi/event-payloads': 'error' } },
  {
    files: mainProcessFiles,
    languageOptions: { globals: { require: 'readonly' } },
    rules: { 'lumi/no-sync-child-process': 'error' },
  },
]
