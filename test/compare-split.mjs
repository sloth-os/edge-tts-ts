import { execFileSync } from "node:child_process";
import { splitTextByByteLength } from "../dist/communicate.js";

const cases = [
  ["short", "short"],
  ["basic", "The rainbow has seven colors. " + "x".repeat(5000)],
  ["newlines", "line1\nline2\nline3\nline4 " + "word ".repeat(2000)],
  ["cjk", "你".repeat(3000) + " hello world"],
  ["entities", "a &amp; b &amp; " + "c ".repeat(3000)],
  ["control", "tab\tchars \x0b\x0c control " + "y ".repeat(3000)],
  ["mixed", "混合 text 混合 " + "z ".repeat(2000)],
  ["entity-boundary", "a&amp;b ".repeat(1500)],
  ["no-space-long", "q".repeat(10000)],
];

let failures = 0;
for (const [name, text] of cases) {
  const tsChunks = [...splitTextByByteLength(text, 4096)];
  const ts = tsChunks.map((c) => c.toString("utf-8"));
  const py = execFileSync(
    "/home/ubuntu/Downloads/edge-tts-api/.venv/bin/python",
    ["-I", "/home/ubuntu/Downloads/edge-tts-ts/test/compare-split.py"],
    { input: Buffer.from(text, "utf-8") },
  )
    .toString("utf-8")
    .split("\x00");
  // Compare chunk lists
  const sameCount = ts.length === py.length;
  let sameContent = sameCount;
  if (sameCount) {
    for (let i = 0; i < ts.length; i++) {
      if (ts[i] !== py[i]) {
        sameContent = false;
        console.log(`  chunk ${i} differs:`);
        console.log(`    ts: ${JSON.stringify(ts[i]?.slice(0, 80))}...`);
        console.log(`    py: ${JSON.stringify(py[i]?.slice(0, 80))}...`);
        break;
      }
    }
  }
  const ok = sameCount && sameContent;
  if (!ok) failures++;
  console.log(
    `${name}: ${ok ? "MATCH" : `DIFFER (ts ${ts.length} chunks, py ${py.length} chunks)`}`,
  );
}
process.exit(failures === 0 ? 0 : 1);
