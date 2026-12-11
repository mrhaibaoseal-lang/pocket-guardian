import { defineConfig } from 'vitest/config';

// 根目錄 tsconfig 繼承 expo（這裡沒裝），直接給 esbuild 一份內嵌設定避免解析失敗。
export default defineConfig({
  esbuild: { tsconfigRaw: '{"compilerOptions":{"target":"ES2022"}}' },
  test: { include: ['test/**/*.test.ts'] },
});
