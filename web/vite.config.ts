import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, searchForWorkspaceRoot, type Plugin } from 'vite'

/** `vite build --mode panel` (npm run build:panel) builds only the menu bar panel into ../tray/dist (Tauri's frontendDist). */
const PANEL_OUT = path.resolve(__dirname, '../tray/dist')

/** Tauri loads index.html from frontendDist, so the panel entry (panel.html) is written as index.html. */
function panelAsIndex(): Plugin {
  return {
    name: 'panel-as-index',
    apply: 'build',
    enforce: 'post',
    generateBundle(_opts, bundle) {
      const html = bundle['panel.html']
      if (!html || html.type !== 'asset') return
      delete bundle['panel.html']
      this.emitFile({ type: 'asset', fileName: 'index.html', source: html.source })
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), ...(mode === 'panel' ? [panelAsIndex()] : [])],
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
  server: {
    // The panel's browser preview (/panel.html) reads the sample snapshot from ../tray/fixtures.
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), path.resolve(__dirname, '../tray/fixtures')] },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4417',
        changeOrigin: true,
        // The API refuses writes from other origins; the dev page is served from another port, so present it as the app.
        configure: (proxy) => proxy.on('proxyReq', (req) => req.getHeader('origin') && req.setHeader('origin', 'http://127.0.0.1:4417')),
      },
    },
  },
  build:
    mode === 'panel'
      ? {
          outDir: PANEL_OUT, // only this folder is emptied
          emptyOutDir: true,
          rollupOptions: { input: path.resolve(__dirname, 'panel.html') },
        }
      : { outDir: '../dist/web', emptyOutDir: true },
  ...(mode === 'panel' ? { base: './', publicDir: false as const } : {}),
}))
