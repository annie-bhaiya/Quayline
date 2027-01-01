// Preloaded with `node --require` by ocrSelector.test.ts (via fallback-child.ts). Node also runs --require preloads in
// worker threads, so inside the paddle worker loading onnxruntime-node's native binding fails exactly as it does on a
// platform for which onnxruntime-node ships no binary (e.g. Intel macOS): the "paddle" engine is then unavailable with
// the reason "onnxruntime-node failed to load". The reader loads no other native addon (tesseract is WASM).
"use strict";
const Module = require("node:module");
Module._extensions[".node"] = () => {
  throw new Error("simulated: no onnxruntime-node binary for this platform");
};
