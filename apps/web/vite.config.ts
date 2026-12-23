import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readHostEnvValue } from "../../packages/dev-tools/host-env.ts";

export default defineConfig(({ command }) => {
  const configuredPort = process.env.PORT ?? (command === "serve" ? readHostEnvValue("PORT") : undefined);
  const serverPort = Number(configuredPort || 3000);

  return {
    plugins: [react(), tailwindcss()],
    envDir: command === "serve" ? fileURLToPath(new URL(".", import.meta.url)) : false,
    server: {
      proxy: {
        "/api/me/computers/connect": {
          target: `http://127.0.0.1:${serverPort}`,
          ws: true,
          changeOrigin: true,
        },
        "/health": { target: `http://127.0.0.1:${serverPort}` },
        "/api": {
          target: `http://127.0.0.1:${serverPort}`,
          changeOrigin: true,
        },
      },
    },
  };
});
