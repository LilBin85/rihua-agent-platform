import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

/**
 * 面板前端构建（M5-6）：React 19 + Vite + TS。
 * 产物落到 `src/panel/dist/`，由 `src/panel/server.ts` 静态托管（面板进程只读任务目录）。
 */
export default defineConfig({
  root: fileURLToPath(new URL('./ui', import.meta.url)),
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL('./dist', import.meta.url)),
    emptyOutDir: true,
  },
});
