// Renders every NF case's invoice image (a doc_upload step with image.html) with headless Firefox into harness/cases/images/<hash>.png.
//   npx tsx harness/cases/render.ts            (FIREFOX=/path/to/firefox if it is not on PATH)
// The file name is the hash of the rendered page (nfImages.ts imageFile), so an edited case gets a new image and a missing one is
// reported by the validator. Images nobody references any more are removed. Development-time only: the harness only reads the PNGs.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_CASES } from "../corpus.ts";
import { loadCaseFiles } from "../caseFile.ts";
import { IMAGE_DIR, IMAGE_H, IMAGE_W, imageFile, imagePage, type ImageSrc } from "../nfImages.ts";

const FIREFOX = process.env.FIREFOX ?? "firefox";
const r = loadCaseFiles(undefined, ALL_CASES.map((c) => c.id));
if (r.errors.length) { for (const e of r.errors) console.log("ERROR: " + e); process.exit(1); }
const want = new Map<string, ImageSrc>();
for (const c of r.cases) for (const s of c.steps ?? []) if (s.op === "doc_upload" && s.image?.html !== undefined) want.set(imageFile(s.image), s.image);
mkdirSync(IMAGE_DIR, { recursive: true });
// a snap Firefox can read and write neither /tmp nor hidden (dot) folders in the home directory: work next to the images
const work = mkdtempSync(join(IMAGE_DIR, "..", "render-work-"));
let made = 0;
try {
  for (const [file, im] of want) {
    if (existsSync(join(IMAGE_DIR, file))) continue;
    const html = join(work, "page.html"), png = join(work, "shot.png"), prof = join(work, "profile");
    mkdirSync(prof, { recursive: true });
    writeFileSync(html, imagePage(im.html!));
    execFileSync(FIREFOX, ["--headless", "--no-remote", "--profile", prof, `--window-size=${im.width ?? IMAGE_W},${im.height ?? IMAGE_H}`, "--screenshot", png, `file://${html}`], { stdio: "ignore", timeout: 120_000 });
    if (!existsSync(png)) throw new Error(`firefox wrote no screenshot for ${file}`);
    renameSync(png, join(IMAGE_DIR, file));
    made++;
    console.log(`rendered ${file}`);
  }
} finally { rmSync(work, { recursive: true, force: true }); }
let removed = 0;
for (const f of readdirSync(IMAGE_DIR)) if (f.endsWith(".png") && !want.has(f)) { rmSync(join(IMAGE_DIR, f)); removed++; }
console.log(`images: ${want.size} referenced, ${made} rendered now, ${removed} unreferenced removed`);
