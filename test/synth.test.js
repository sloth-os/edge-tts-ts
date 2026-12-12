import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeProsody,
  prosodyFromConfig,
  injectProsody,
  extractVoiceFromSsml,
  extractTextFromSsml,
} from "../dist/server/synth.js";

test("normalizeProsody adds explicit plus", () => {
  assert.equal(normalizeProsody("10%", "rate"), "+10%");
  assert.equal(normalizeProsody("+10%", "rate"), "+10%");
  assert.equal(normalizeProsody("-5%", "rate"), "-5%");
  assert.equal(normalizeProsody("5Hz", "pitch"), "+5Hz");
});

test("normalizeProsody rejects empty", () => {
  assert.throws(() => normalizeProsody("", "rate"));
  assert.throws(() => normalizeProsody("  ", "rate"));
});

test("prosodyFromConfig collects set fields", () => {
  const prosody = prosodyFromConfig({ voice: "v", rate: "+10%", volume: "-20%" });
  assert.deepEqual(prosody, { rate: "+10%", volume: "-20%" });
});

test("prosodyFromConfig handles null", () => {
  assert.deepEqual(prosodyFromConfig(null), {});
});

test("injectProsody wraps first voice content", () => {
  const ssml = '<speak><voice name="v">text</voice></speak>';
  const out = injectProsody(ssml, { rate: "+10%" });
  assert.equal(
    out,
    '<speak><voice name="v"><prosody rate="+10%">text</prosody></voice></speak>',
  );
});

test("injectProsody leaves ssml untouched when empty prosody", () => {
  const ssml = '<speak><voice name="v">text</voice></speak>';
  assert.equal(injectProsody(ssml, {}), ssml);
});

test("extractVoiceFromSsml", () => {
  assert.equal(
    extractVoiceFromSsml('<voice name="en-US-JennyNeural">hi</voice>'),
    "en-US-JennyNeural",
  );
  assert.equal(extractVoiceFromSsml("<voice name='en-US-JennyNeural'>hi</voice>"), "en-US-JennyNeural");
  assert.equal(extractVoiceFromSsml("no voice here"), null);
});

test("extractTextFromSsml", () => {
  assert.equal(
    extractTextFromSsml("<speak><voice>hello world</voice></speak>"),
    "hello world",
  );
  assert.equal(extractTextFromSsml("plain text"), "plain text");
});
