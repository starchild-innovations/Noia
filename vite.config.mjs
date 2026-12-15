import { defineConfig, loadEnv } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig(({ mode }) => {
  // The API server's port: PORT from the environment or .env, as the server reads it.
  const apiPort = loadEnv(mode, process.cwd(), "").PORT || 3000;
  return {
  plugins: [svelte()],
  root: ".",
  publicDir: "static",
  build: {
    outDir: "dist",
    emptyOutDir: true
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: true,
        // The server refuses changes from other origins. Requests from this dev
        // page are same-origin to Vite, so present them as the server's own
        // origin; any other origin is passed through and still refused.
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq, req) => {
            const origin = req.headers.origin;
            if (origin && /^http:\/\/(localhost|127\.0\.0\.1):5173$/.test(origin)) {
              proxyReq.setHeader("origin", `http://127.0.0.1:${apiPort}`);
            }
          });
        }
      }
    }
  }
  };
});
