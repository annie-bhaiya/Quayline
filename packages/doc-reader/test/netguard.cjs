// Test-only network tripwire. Loaded with `node --require`, which Node also runs in every worker thread
// (unlike --import), so it arms inside tesseract.js's OCR worker too. Every outbound API throws and is
// reported on stderr as "[net-guard] BLOCKED <api> thread=<id>".
"use strict";
const { threadId } = require("node:worker_threads");
const say = (s) => process.stderr.write(`[net-guard] ${s} thread=${threadId}\n`);
const trip = (name) => function blocked() { say(`BLOCKED ${name}`); throw new Error(`network disabled by test guard: ${name}`); };
// The ONE local connection allowed: tsx's loader (used when Node has no built-in TypeScript, e.g. the Ubuntu nodejs package) always
// opens the Unix-domain socket <tmpdir>/tsx-<uid>/<ppid>.pipe to its parent (watch mode; fails silently when nobody listens). A Unix
// socket path cannot reach the network; any host / port, and any other path, is still blocked.
const { join } = require("node:path");
const TSX_PIPE = new RegExp(`^${join(require("node:os").tmpdir(), "tsx-").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\d+/\\d+\\.pipe$`);
const pathOf = (a) => (Array.isArray(a) ? pathOf(a[0]) : typeof a === "string" ? a : a && typeof a === "object" && a.host === undefined && a.port === undefined ? a.path : undefined);
const tsxPipe = (a) => typeof pathOf(a) === "string" && TSX_PIPE.test(pathOf(a));
const guard = (name, orig) => function guarded(...args) { if (tsxPipe(args[0])) return orig.apply(this, args); return trip(name).apply(this, args); };

globalThis.fetch = async function fetch() { say("BLOCKED fetch"); throw new TypeError("network disabled by test guard: fetch"); };
for (const [mod, fns] of [
  ["node:http", ["request", "get"]],
  ["node:https", ["request", "get"]],
  ["node:http2", ["connect"]],
  ["node:net", ["connect", "createConnection"]],
  ["node:tls", ["connect"]],
  ["node:dns", ["lookup", "resolve", "resolve4", "resolve6"]],
]) {
  const m = require(mod);
  for (const f of fns) m[f] = mod === "node:net" ? guard(`${mod}.${f}`, m[f]) : trip(`${mod}.${f}`);
}
const S = require("node:net").Socket.prototype;
S.connect = guard("net.Socket.connect", S.connect);
require("node:dns").promises.lookup = trip("dns.promises.lookup");
say("armed");
