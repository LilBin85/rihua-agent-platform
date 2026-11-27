import { defineConfig } from 'vitest/config';

/**
 * 全仓测试口径（附随 M7-7c 的测试基础设施维护）。
 *
 * 显式超时：vitest 默认 `testTimeout` 5s / `hookTimeout` 10s 对本仓过紧——单文件里有 DuckDB 建库
 * （`buildDatabase` 约 40s）、真 AgentSession 循环与 Codemode WASM 启动，`tests/` 并行 20 个文件时
 * 一个本应 1–2s 的用例偶发越过 5s（`scout.test.ts` 15 轮上限、`rework.test.ts` 两轮返工；
 * 基线 `a6b618c` 上同样复现，与本轮改动无关）。逐个 `it` 补超时只治已发生的那两处，
 * 这里按"同一类问题一次性定口径"处理：正常用例远达不到 30s，真挂死的用例仍在 30s 内失败。
 *
 * 已有用例里的显式 60s/120s 保持原样（它们针对建库/多轮 agent，是各自的真实上限）。
 */
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
