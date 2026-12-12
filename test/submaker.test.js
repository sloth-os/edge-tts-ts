import { test } from "node:test";
import assert from "node:assert/strict";
import { SubMaker } from "../dist/submaker.js";
import { msToSrtTimestamp, compose } from "../dist/srtComposer.js";

test("msToSrtTimestamp", () => {
  assert.equal(msToSrtTimestamp(0), "00:00:00,000");
  assert.equal(msToSrtTimestamp(1000), "00:00:01,000");
  assert.equal(msToSrtTimestamp(3661500), "01:01:01,500");
});

test("SubMaker feeds and produces SRT", () => {
  const submaker = new SubMaker();
  submaker.feed({ type: "WordBoundary", offset: 0, duration: 10_000_000 / 2, text: "Hello" });
  submaker.feed({ type: "WordBoundary", offset: 10_000_000 / 2, duration: 10_000_000 / 2, text: "world" });
  const srt = submaker.getSrt();
  assert.ok(srt.includes("Hello"));
  assert.ok(srt.includes("world"));
  assert.ok(srt.includes("00:00:00,000 --> 00:00:00,500"));
});

test("SubMaker rejects wrong types", () => {
  const submaker = new SubMaker();
  assert.throws(() => submaker.feed({ type: "audio", data: new Uint8Array() }));
});

test("compose skips empty subtitles", () => {
  const srt = compose([
    { index: 1, start: 0, end: 100, content: "" },
    { index: 2, start: 0, end: 100, content: "x" },
  ]);
  assert.ok(!srt.startsWith("1\n\n"));
  assert.ok(srt.includes("x"));
});
