// vitest 配置：存储加固测试矩阵（test/）。
//
// 环境用 node + fake-indexeddb（test/setup.ts 里装），不起 jsdom：
// 被测代码只碰 IndexedDB / localStorage，不需要真实 DOM，node 环境快很多。
import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: {
      // 与 tsconfig 的 "paths" 保持一致，源码里的 "@/lib/..." 才能被解析
      "@": fileURLToPath(new URL("./", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    setupFiles: ["test/setup.ts"],
    include: ["test/**/*.test.ts"],
    // 被测模块（kv-db / settings-db / story-storage）都有模块级状态，
    // 每个测试文件用独立的 worker 进程，避免状态互相污染。
    pool: "forks",
  },
});
