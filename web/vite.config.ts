import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4417',
        changeOrigin: true,
        // The API refuses writes from other origins; the dev page is served from another port, so present it as the app.
        configure: (proxy) => proxy.on('proxyReq', (req) => req.getHeader('origin') && req.setHeader('origin', 'http://127.0.0.1:4417')),
      },
    },
  },
  build: { outDir: '../dist/web', emptyOutDir: true },
})
