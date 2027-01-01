import { defineConfig } from "vite";
import { app, WINDOW_HEADERS } from "./vite.shared.ts";
export default defineConfig(({ command, mode }) => ({ ...app("chat", Number(process.env.QUAYLINE_CHAT_PORT ?? 5173), WINDOW_HEADERS), define: { __QUAYLINE_DEMO__: command === "serve" && mode === "demo" } }));
