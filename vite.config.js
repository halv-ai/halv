import { createHash } from "node:crypto";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// The Tauri 2 CLI sets TAURI_ENV_* for its hook commands, such as
// beforeBuildCommand. TAURI_ENV_DEBUG is "true" for `tauri dev` and
// `tauri build --debug`, and "false" for a release build.
// https://v2.tauri.app/reference/environment-variables/
export function tauriBuildOptions(env) {
    const debug = env.TAURI_ENV_DEBUG === "true";
    return {
        // Windows uses WebView2, which is Chromium 105 or newer.
        // macOS 11, the oldest supported version, ships Safari 14. Do not go lower:
        // for safari13, esbuild minifies xterm's requestMode into code that throws,
        // and the terminal freezes when a CLI such as Codex queries a mode
        // (xtermjs/xterm.js#5800, evanw/esbuild#4508).
        target: env.TAURI_ENV_PLATFORM === "windows" ? "chrome105" : "safari14",
        minify: debug ? false : "esbuild",
        sourcemap: debug,
    };
}
export default defineConfig({
    plugins: [
        react(),
        {
            name: "halv-visual-worktree",
            apply: "serve",
            configureServer(server) {
                const marker = createHash("sha256").update(server.config.root).digest("hex");
                server.middlewares.use("/ux-audit.html", (_request, response, next) => {
                    response.setHeader("X-Halv-Worktree", marker);
                    next();
                });
            },
        },
    ],
    clearScreen: false,
    server: {
        host: "127.0.0.1",
        port: 1420,
        strictPort: true,
        watch: {
            ignored: ["**/src-tauri/**"],
        },
    },
    // Tauri build and signing variables stay server-side; only explicit Vite vars reach the client.
    envPrefix: ["VITE_"],
    build: {
        rollupOptions: { input: { main: "index.html", tray: "tray.html" } },
        ...tauriBuildOptions(process.env),
    },
});
