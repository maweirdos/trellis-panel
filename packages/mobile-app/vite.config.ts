import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from 'tailwindcss'
import autoprefixer from 'autoprefixer'
import { resolve } from 'node:path'

const pkgDir = import.meta.dirname
const repoRoot = resolve(pkgDir, '../..')

export default defineConfig({
  root: pkgDir,
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@mobile': resolve(pkgDir, 'src'),
      '@shared': resolve(repoRoot, 'src/shared'),
      '@workspace': resolve(repoRoot, 'packages/workspace-ui/src'),
      '@brand': resolve(repoRoot, 'resources/brand')
    },
    dedupe: ['react', 'react-dom', 'zustand', 'clsx', 'lucide-react']
  },
  css: {
    postcss: {
      plugins: [
        tailwindcss({ config: resolve(pkgDir, 'tailwind.config.cjs') }),
        autoprefixer()
      ]
    }
  },
  server: {
    host: '0.0.0.0',
    port: 5448,
    strictPort: true,
    fs: {
      allow: [repoRoot]
    },
    proxy: {
      '/api/mobile': {
        target: process.env.CRUX_MOBILE_UPSTREAM ?? 'http://127.0.0.1:39610',
        changeOrigin: false
      },
      '/ws/mobile': {
        target: process.env.CRUX_MOBILE_UPSTREAM ?? 'http://127.0.0.1:39610',
        ws: true,
        changeOrigin: false
      }
    }
  },
  build: {
    outDir: resolve(pkgDir, 'dist'),
    emptyOutDir: true,
    target: ['es2022', 'safari16', 'chrome111'],
    sourcemap: false
  }
})
