import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTextMessage, parseBinaryMessage, makeTextMessage, makeBinaryMessage, boundaryMetadata, sessionEndMetadata, SynthesisContext } from "../dist/server/protocol.js";

test("parse text message", () => {
  const msg = parseTextMessage(
    "X-RequestId:abc\r\nContent-Type:application/json; charset=utf-8\r\nPath:turn.start\r\n\r\n{}",
  );
  assert.equal(msg.path, "turn.start");
  assert.equal(msg.requestId, "abc");
  assert.equal(msg.contentType, "application/json; charset=utf-8");
  assert.equal(msg.text, "{}");
});

test("roundtrip text message", () => {
  const wire = makeTextMessage("ssml", "req-1", "application/ssml+xml", "<speak/>");
  const parsed = parseTextMessage(wire);
  assert.equal(parsed.path, "ssml");
  assert.equal(parsed.requestId, "req-1");
  assert.equal(parsed.contentType, "application/ssml+xml");
  assert.equal(parsed.text, "<speak/>");
});

test("binary message roundtrip", () => {
  const body = Buffer.from([1, 2, 3, 4]);
  const wire = makeBinaryMessage("audio", "req-2", "audio/mpeg", body);
  const parsed = parseBinaryMessage(wire);
  assert.equal(parsed.path, "audio");
  assert.equal(parsed.requestId, "req-2");
  assert.equal(parsed.contentType, "audio/mpeg");
  assert.deepEqual(parsed.data, body);
});

test("boundary metadata shape", () => {
  const meta = boundaryMetadata("WordBoundary", "hello", 100, 50);
  assert.equal(meta.Type, "WordBoundary");
  assert.equal(meta.Data.Offset, 100);
  assert.equal(meta.Data.Duration, 50);
  assert.equal(meta.Data.text.Text, "hello");
  assert.equal(meta.Data.text.Length, 5);
  assert.equal(meta.Data.text.BoundaryType, "Word");
});

test("session end metadata", () => {
  const meta = sessionEndMetadata(1_000_000);
  assert.equal(meta.Type, "SessionEnd");
  assert.equal(meta.Data.Offset, 1_000_000);
});

test("synthesis context parsing", () => {
  const ctx = SynthesisContext.fromPayload(
    JSON.stringify({
      synthesis: {
        audio: {
          metadataOptions: {
            wordBoundaryEnabled: true,
            sentenceBoundaryEnabled: false,
            sessionEndEnabled: true,
          },
          outputFormat: "riff-24khz-16bit-mono-pcm",
        },
      },
    }),
  );
  assert.equal(ctx.outputFormat, "riff-24khz-16bit-mono-pcm");
  assert.equal(ctx.wordBoundaryEnabled, true);
  assert.equal(ctx.sentenceBoundaryEnabled, false);
  assert.equal(ctx.sessionEndEnabled, true);
});

test("synthesis context defaults", () => {
  const ctx = SynthesisContext.fromPayload("not json");
  assert.equal(ctx.outputFormat, "audio-24khz-48kbitrate-mono-mp3");
  assert.equal(ctx.sessionEndEnabled, true);
});
