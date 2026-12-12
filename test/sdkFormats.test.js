import { test } from "node:test";
import assert from "node:assert/strict";
import { negotiate, contentTypeFor } from "../dist/server/sdkFormats.js";

test("riff formats map to raw with client header", () => {
  const fmt = negotiate("riff-24khz-16bit-mono-pcm");
  assert.equal(fmt.transcodeFormat, "raw-24khz-16bit-mono-pcm");
  assert.equal(fmt.hasClientHeader, true);
  assert.ok(fmt.isPcm);
  assert.equal(contentTypeFor(fmt), "audio/pcm");
});

test("raw formats are headerless", () => {
  const fmt = negotiate("raw-16khz-16bit-mono-pcm");
  assert.equal(fmt.transcodeFormat, "raw-16khz-16bit-mono-pcm");
  assert.equal(fmt.hasClientHeader, false);
});

test("mp3 formats map directly", () => {
  const fmt = negotiate("audio-24khz-48kbitrate-mono-mp3");
  assert.equal(fmt.transcodeFormat, "audio-24khz-48kbitrate-mono-mp3");
  assert.equal(fmt.isMp3, true);
  assert.equal(contentTypeFor(fmt), "audio/mpeg");
});

test("unknown opus formats fall back to pcm at closest rate", () => {
  const fmt = negotiate("ogg-24khz-16bit-mono-opus");
  assert.equal(fmt.transcodeFormat, "raw-24khz-16bit-mono-pcm");
  assert.ok(fmt.isPcm);
});

test("webm opus falls back", () => {
  const fmt = negotiate("webm-24khz-16bit-mono-opus");
  assert.equal(fmt.transcodeFormat, "raw-24khz-16bit-mono-pcm");
});

test("empty format falls back to 24khz pcm", () => {
  const fmt = negotiate("");
  assert.equal(fmt.transcodeFormat, "raw-24khz-16bit-mono-pcm");
});
