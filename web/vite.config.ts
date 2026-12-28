import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { searchForWorkspaceRoot } from 'vite'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { crepeHasを外す } from './vite/rewriteCrepeHas.ts'

/** core サーバの待ち受け先（設計§12 の既定値）。 */
const CORE_ORIGIN = 'http://127.0.0.1:8787'

/**
 * `node_modules` の実体の場所。版上げの門1が使う測る用ツリーは、`node_modules` を開発ツリーへの
 * リンクで持つ。Vite は `?inline` で読むファイルの実体が作業場所の外にあると「Denied ID」で断る
 * （`MemoPane/blockNoteStyles.ts` の BlockNote の CSS）ので、実体の場所も読んでよい場所に足す。
 */
const NODE_MODULES = path.resolve(import.meta.dirname, 'node_modules')
const NODE_MODULES_REAL = existsSync(NODE_MODULES) ? realpathSync(NODE_MODULES) : NODE_MODULES

export default defineConfig({
  plugins: [react(), tailwindcss(), crepeHasを外す()],
  resolve: {
    // shadcn/ui が生成するコードは "@/..." エイリアスを前提にしている
    alias: { '@': path.resolve(import.meta.dirname, './src') },
  },
  server: {
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), NODE_MODULES_REAL] },
    // 開発中は vite の HMR を使いたいので、WebSocket と API だけ core へ中継する。
    // 本番（単一バイナリ）では core 自身が web を配信するのでこの設定は使われない
    proxy: {
      '/ws': { target: CORE_ORIGIN, ws: true },
      '/api': { target: CORE_ORIGIN },
    },
  },
  build: {
    // core が rust-embed でこのフォルダを取り込み、単一バイナリへ同梱する（設計§1）
    outDir: 'dist',
    emptyOutDir: true,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // E2E は Playwright が担当するので Vitest の対象から外す
    exclude: ['e2e/**', 'node_modules/**', 'dist/**'],
  },
})
