import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    // .tmp/ 是 gitignore 的一次性暂存区（会话调试脚本），不属于仓库代码，不参与 lint
    // src/panel/dist/ 是前端构建产物（M5-6），同样不参与 lint
    ignores: ['node_modules/', 'tasks/', 'data/', 'coverage/', '.tmp/', 'src/panel/dist/'],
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
  {
    // 面板前端（M5-6）跑在浏览器：换用 browser globals（fetch/EventSource/document）
    files: ['src/panel/ui/**/*.{ts,tsx}'],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
);
