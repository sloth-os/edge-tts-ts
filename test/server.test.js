import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AzureCompatibleTtsServer } from "../dist/server/app.js";

async function startServer() {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-tts-srv-"));
  const server = new AzureCompatibleTtsServer({
    host: "127.0.0.1",
    port: 0, // ephemeral
    outputDir,
  });
  await server.start();
  const port = server.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  return { server, base, outputDir };
}

test("health endpoint", async () => {
  const { server, base } = await startServer();
  try {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
  } finally {
    await server.stop();
  }
});

test("voices list endpoint maps to Azure shape", async () => {
  const { server, base } = await startServer();
  try {
    const res = await fetch(`${base}/cognitiveservices/voices/list`);
    assert.equal(res.status, 200);
    const voices = await res.json();
    assert.ok(Array.isArray(voices));
    assert.ok(voices.length > 100, `expected 100+ voices, got ${voices.length}`);
    const voice = voices[0];
    for (const key of [
      "Name",
      "DisplayName",
      "ShortName",
      "Gender",
      "Locale",
      "SampleRateHertz",
      "VoiceType",
      "Status",
      "WordsPerMinute",
    ]) {
      assert.ok(key in voice, `missing key ${key}`);
    }
  } finally {
    await server.stop();
  }
});

test("REST TTS rejects missing output format", async () => {
  const { server, base } = await startServer();
  try {
    const res = await fetch(`${base}/cognitiveservices/v1`, {
      method: "POST",
      headers: { "Content-Type": "application/ssml+xml" },
      body: "<speak/>",
    });
    assert.equal(res.status, 400);
    const err = await res.json();
    assert.equal(err.error.code, "BadRequest");
  } finally {
    await server.stop();
  }
});

test("REST TTS rejects wrong content type", async () => {
  const { server, base } = await startServer();
  try {
    const res = await fetch(`${base}/cognitiveservices/v1`, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "X-Microsoft-OutputFormat": "riff-24khz-16bit-mono-pcm",
      },
      body: "<speak/>",
    });
    assert.equal(res.status, 415);
    const err = await res.json();
    assert.equal(err.error.code, "UnsupportedMediaType");
  } finally {
    await server.stop();
  }
});

test("batch synthesis API contract", async () => {
  const { server, base } = await startServer();
  try {
    // Create a job (PlainText requires voice).
    const createRes = await fetch(
      `${base}/texttospeech/batchsyntheses/job-1?api-version=2024-04-01`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inputKind: "PlainText",
          synthesisConfig: { voice: "en-US-JennyNeural" },
          inputs: [{ content: "hello world" }],
          properties: {
            outputFormat: "riff-24khz-16bit-mono-pcm",
          },
        }),
      },
    );
    assert.equal(createRes.status, 201);
    const job = await createRes.json();
    assert.equal(job.id, "job-1");
    assert.ok(["NotStarted", "Running"].includes(job.status));
    assert.equal(job.properties.outputFormat, "riff-24khz-16bit-mono-pcm");

    // Get it back.
    const getRes = await fetch(
      `${base}/texttospeech/batchsyntheses/job-1?api-version=2024-04-01`,
    );
    assert.equal(getRes.status, 200);
    assert.equal((await getRes.json()).id, "job-1");

    // List jobs.
    const listRes = await fetch(
      `${base}/texttospeech/batchsyntheses?api-version=2024-04-01`,
    );
    const listBody = await listRes.json();
    assert.ok(listBody.value.some((j) => j.id === "job-1"));

    // Invalid api-version rejected.
    const badVersion = await fetch(
      `${base}/texttospeech/batchsyntheses?api-version=2020-01-01`,
    );
    assert.equal(badVersion.status, 400);

    // Delete.
    const deleteRes = await fetch(
      `${base}/texttospeech/batchsyntheses/job-1?api-version=2024-04-01`,
      { method: "DELETE" },
    );
    assert.equal(deleteRes.status, 204);

    // Now 404.
    const missing = await fetch(
      `${base}/texttospeech/batchsyntheses/job-1?api-version=2024-04-01`,
    );
    assert.equal(missing.status, 404);
  } finally {
    await server.stop();
  }
});

test("batch synthesis rejects invalid id", async () => {
  const { server, base } = await startServer();
  try {
    const res = await fetch(
      `${base}/texttospeech/batchsyntheses/bad_id?api-version=2024-04-01`,
      { method: "PUT", body: "{}", headers: { "Content-Type": "application/json" } },
    );
    assert.equal(res.status, 400);
  } finally {
    await server.stop();
  }
});
