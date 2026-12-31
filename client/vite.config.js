import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const devPort = Number(process.env.VITE_DEV_PORT) || 5173;
const apiProxyTarget = process.env.VITE_API_PROXY_TARGET || 'http://localhost:5000';
const forceProxy = process.env.VITE_E2E_FORCE_PROXY === '1';

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // Enforce same-origin API requests ('') for production builds (Option A) and
  // isolated E2E proxy runs so a local client/.env URL cannot leak into bundles.
  const forceSameOriginApi = forceProxy || mode === 'production';

  return {
    plugins: [
      react(),
      tailwindcss()
    ],
    ...(forceSameOriginApi
      ? {
          define: {
            'import.meta.env.VITE_API_BASE_URL': JSON.stringify('')
          }
        }
      : {}),
    server: {
      port: devPort,
      strictPort: forceProxy,
      proxy: {
        '/api': {
          target: apiProxyTarget,
          changeOrigin: true
        }
      }
    }
  };
});
