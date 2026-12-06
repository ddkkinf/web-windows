import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { viteStaticCopy } from "vite-plugin-static-copy";
import { localWindowsPlugin } from "./server/local-windows-plugin";

export default defineConfig({
  base: "./",
  plugins: [
    preact(),
    localWindowsPlugin(),
    viteStaticCopy({
      targets: [
        {
          src: "static/*",
          dest: "static",
        },
        {
          src: "node_modules/v86/build/v86.wasm",
          dest: "static/v86",
        },
      ],
    }),
  ],
  optimizeDeps: {
    exclude: ["v86"],
  },
  server: {
    port: 3000,
  },
  define: {
    APP_VERSION: JSON.stringify(process.env.npm_package_version),
  },
});
