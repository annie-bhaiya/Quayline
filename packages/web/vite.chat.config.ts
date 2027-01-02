import {copyFileSync,mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import { defineConfig } from "vite";
import { app, WINDOW_HEADERS } from "./vite.shared.ts";
export default defineConfig(({ command, mode }) => ({ plugins:[{
  name:'dashboard-entry',
  apply:'build',
  closeBundle(){
    const root=fileURLToPath(new URL('./dist/chat/',import.meta.url));
    mkdirSync(root+'dashboard',{recursive:true});
    copyFileSync(root+'index.html',root+'dashboard/index.html');
  },
}], ...app("chat", Number(process.env.QUAYLINE_CHAT_PORT ?? 5173), WINDOW_HEADERS), define: { __QUAYLINE_DEMO__: command === "serve" && mode === "demo" } }));
