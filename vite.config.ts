import { defineConfig, type PreviewServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";

async function mountApi(server: ViteDevServer | PreviewServer) {
  const { app } = await import("./src/server/api/server.js");
  server.middlewares.use((req, res, next) => {
    // Preserve the /api prefix. Vite owns HTML, static assets and hot reload.
    if (req.url?.startsWith("/api/") || req.url === "/health") {
      app(req, res, next);
    } else {
      next();
    }
  });
}

export default defineConfig({
  // Test configuration comes from fixtures, never local dotenv files.
  ...(process.env.VITEST ? { envDir: false as const } : {}),
  plugins: [react(), {
    name: "finvestigate-api",
    configureServer: mountApi,
    configurePreviewServer: mountApi,
  }],
  build: {
    // Keep fonts as same-origin assets under the production CSP.
    assetsInlineLimit: (filePath) => /\.(?:woff2?|ttf|otf)$/i.test(filePath) ? false : undefined,
  },
  server: {
    port: 5173,
  },
});
