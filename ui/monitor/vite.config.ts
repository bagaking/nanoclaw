import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  // Vite does not automatically populate arbitrary keys onto process.env in the config.
  // Load NanoClaw's root `.env` so dev proxy points at the correct monitor server.
  const env = loadEnv(mode, process.cwd(), '');
  const monitorHost = env.NANOCLAW_WEB_UI_HOST || '127.0.0.1';
  const monitorPort = env.NANOCLAW_WEB_UI_PORT || '3766';

  return {
    root: __dirname,
    plugins: [react()],
    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': `http://${monitorHost}:${monitorPort}`,
      },
    },
    build: {
      // Host process serves this under /
      outDir: path.resolve(process.cwd(), 'dist', 'monitor-ui'),
      emptyOutDir: true,
      sourcemap: true,
    },
  };
});
