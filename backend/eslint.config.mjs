import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  { ignores: ['node_modules', 'generated', 'dist'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  // BullMQ lives only in the worker's entry file (piece 23). Everything else, tests
  // included, calls plain functions such as runMonthlyBilling, so no test opens a queue.
  {
    ignores: ['src/worker.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'bullmq',
              message: 'Only src/worker.ts may import bullmq; call the job function instead.',
            },
          ],
        },
      ],
    },
  },
);
