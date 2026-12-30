import react from '@vitejs/plugin-react'
import { resolve } from 'path'
import { defineConfig } from 'vite'

export default defineConfig(async () => ({
  plugins: [react()],

  resolve: {
    alias: {
      '~': resolve(__dirname, 'src')
    }
  },

  clearScreen: false,

  server: {
    port: 1420,
    strictPort: true
    // Market data is fetched directly from Binance's public REST endpoints.
    // Avoiding a Vite proxy prevents dev-server proxy timeouts and DNS errors.
  },

  envPrefix: ['VITE_', 'TAURI_'],
  build: {
    target: process.env.TAURI_PLATFORM == 'windows' ? 'chrome105' : 'safari14',
    minify: !process.env.TAURI_DEBUG ? 'esbuild' : false,
    sourcemap: !!process.env.TAURI_DEBUG
  }
}))
