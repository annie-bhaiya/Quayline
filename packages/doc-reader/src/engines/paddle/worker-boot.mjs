// Entry for the paddle worker thread on a Node build without built-in TypeScript (process.features.typescript false, e.g. the
// Ubuntu / Debian nodejs package): register tsx's loader in THIS thread, then load worker.ts. Plain JS so any Node can start it.
// Local only: tsx transforms the file on disk; nothing is fetched.
import { register } from "tsx/esm/api";
register();
await import("./worker.ts");
