import { cloudflare } from '@cloudflare/vite-plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    cloudflare({
      viteEnvironment: { name: 'worker' },
      ...(command === 'serve'
        ? {
            auxiliaryWorkers: [
              { configPath: './freebuff-realtime/wrangler.jsonc' },
            ],
          }
        : {}),
    }),
  ],
  server: { host: '127.0.0.1', port: 5189, strictPort: true },
  build: { chunkSizeWarningLimit: 900 },
}))
