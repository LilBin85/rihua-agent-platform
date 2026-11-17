import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    // .tmp/ 是 gitignore 的一次性暂存区（会话调试脚本），不属于仓库代码，不参与 lint
    ignores: ['node_modules/', 'tasks/', 'data/', 'coverage/', '.tmp/'],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      // R-TYP-01：禁止 any（含 as any）
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
);
