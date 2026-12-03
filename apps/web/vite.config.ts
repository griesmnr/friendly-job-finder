import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    port: 5173,
    // Bind all interfaces, not just the container's loopback -- Docker's
    // published port (docker-compose.yml's "127.0.0.1:5173:5173" on the
    // HOST side) forwards to the container's actual network interface, not
    // its loopback, so a server bound to localhost-only here is reachable
    // from inside the container but not from the host Mac.
    host: true,
    proxy: {
      // apps/web (5173) and apps/api (3000) are different origins in dev.
      // Without this, a browser fetch from the splash page to apps/api
      // gets a response with no Access-Control-Allow-Origin header and the
      // browser discards it before JS ever sees it -- apps/api has no CORS
      // plugin, and adding one is a bigger, more permanent decision than
      // this scaffold should make unilaterally. Proxying keeps the browser
      // on a single origin (5173) instead, which is also the shape
      // production will need anyway (a reverse proxy, or CORS configured
      // deliberately) -- see src/lib/api.ts.
      "/api": {
        target: "http://localhost:3000",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
});
