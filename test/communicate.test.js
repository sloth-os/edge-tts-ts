import { test } from "node:test";
import assert from "node:assert/strict";
import {
  splitTextByByteLength,
  removeIncompatibleCharacters,
  mkssml,
  dateToString,
  ssmlHeadersPlusData,
  getHeadersAndData,
  connectId,
} from "../dist/communicate.js";
import { TTSConfig } from "../dist/dataClasses.js";
import { DRM } from "../dist/drm.js";

test("removeIncompatibleCharacters strips control chars", () => {
  assert.equal(removeIncompatibleCharacters("a\u0007b"), "a b");
  assert.equal(removeIncompatibleCharacters("a\u000bb"), "a b");
  assert.equal(removeIncompatibleCharacters("a\u001fb"), "a b");
  assert.equal(removeIncompatibleCharacters("a\nb"), "a\nb");
});

test("splitTextByByteLength basic split on spaces", () => {
  const chunks = [...splitTextByByteLength("hello world foo bar", 11)];
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 11);
  }
  // reassemble (whitespace-normalized) equals original
  assert.equal(
    chunks.map((c) => c.toString()).join(" ").replace(/\s+/g, " "),
    "hello world foo bar",
  );
});

test("splitTextByByteLength respects byte length for multibyte", () => {
  // No whitespace: matches the Python reference (single chunk, no split
  // point exists), verified against edge-tts's split_text_by_byte_length.
  const text = "你好世界".repeat(50);
  const chunks = [...splitTextByByteLength(text, 40)];
  assert.equal(chunks.map((c) => c.toString()).join(""), text);
});

test("splitTextByByteLength splits multibyte at whitespace", () => {
  const text = "你好 世界 你好 世界 你好 世界";
  const chunks = [...splitTextByByteLength(text, 12)];
  for (const chunk of chunks) {
    // 12 bytes = 3 CJK chars; chunks are trimmed like the Python reference
    assert.ok(chunk.length <= 12, `chunk too long: ${chunk.length}`);
  }
  // every chunk decodes cleanly (no broken UTF-8); split-point whitespace
  // is trimmed away, matching split_text_by_byte_length
  assert.equal(chunks.map((c) => c.toString()).join(""), "你好世界你好世界你好世界");
});

test("splitTextByByteLength handles empty", () => {
  assert.equal([...splitTextByByteLength("", 10)].length, 0);
  assert.equal([...splitTextByByteLength("   ", 10)].length, 0);
});

test("splitTextByByteLength prefers newlines", () => {
  const chunks = [...splitTextByByteLength("aaa\nbbb ccc", 7)];
  assert.equal(chunks[0].toString(), "aaa");
});

test("mkssml builds the edge-tts SSML template", () => {
  const tc = new TTSConfig("en-US-TestNeural", "+0%", "+0%", "+0Hz", "SentenceBoundary");
  const ssml = mkssml(tc, "hello");
  assert.ok(ssml.includes("<voice name='Microsoft Server Speech Text to Speech Voice (en-US, TestNeural)'>"));
  assert.ok(ssml.includes("<prosody pitch='+0Hz' rate='+0%' volume='+0%'>"));
  assert.ok(ssml.endsWith("hello</prosody></voice></speak>"));
});

test("dateToString looks like a JS date string", () => {
  const s = dateToString();
  assert.match(s, /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{2} \d{4} \d{2}:\d{2}:\d{2} GMT\+0000 \(Coordinated Universal Time\)$/);
});

test("ssmlHeadersPlusData", () => {
  const wire = ssmlHeadersPlusData("req", "ts", "<speak/>");
  assert.ok(wire.startsWith("X-RequestId:req\r\n"));
  assert.ok(wire.includes("Path:ssml\r\n\r\n<speak/>"));
  const sep = wire.indexOf("\r\n\r\n");
  const [headers, body] = getHeadersAndData(Buffer.from(wire, "utf-8"), sep);
  assert.equal(headers.get("Path"), "ssml");
  // Matches the Python reference: body includes the second "\r\n" of the
  // header/body separator (data[header_length + 2:]).
  assert.equal(body.toString(), "\r\n<speak/>");
});

test("connectId is a dashed uuid", () => {
  const id = connectId();
  assert.equal(id.length, 32);
  assert.ok(!id.includes("-"));
});

test("TTSConfig validates prosody patterns", () => {
  assert.throws(() => new TTSConfig("en-US-TestNeural", "50%", "+0%", "+0Hz", "SentenceBoundary"));
  assert.throws(() => new TTSConfig("en-US-TestNeural", "+0%", "+0%", "5Hz", "SentenceBoundary"));
  assert.throws(() => new TTSConfig("en-US-TestNeural", "+0%", "+0%", "+0Hz", "Nope"));
});

test("DRM.generateSecMsGec matches the Python implementation", () => {
  // Freeze the clock at unix ts 2000000000.0 and compare with the
  // reference SHA computed by edge-tts's drm.py for the same input.
  const ts = 2000000000.0;
  DRM.getUnixTimestamp = () => ts;
  assert.equal(
    DRM.generateSecMsGec(),
    "37DE13CC8006176347A5E9980239C6BF7A9344FA553B5A1B2C223C45B60B7385",
  );
});
