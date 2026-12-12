import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JobStore, STATUS_SUCCEEDED, STATUS_RUNNING, STATUS_FAILED } from "../dist/server/store.js";

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-tts-test-"));
  return { dir, store: new JobStore(dir) };
}

function makeRecord(id, status = STATUS_RUNNING) {
  return {
    id,
    status,
    createdDateTime: new Date().toISOString(),
    lastActionDateTime: new Date().toISOString(),
    inputKind: "PlainText",
    customVoices: {},
    properties: {
      timeToLiveInHours: 744,
      outputFormat: "riff-24khz-16bit-mono-pcm",
      concatenateResult: false,
      decompressOutputFiles: false,
      wordBoundaryEnabled: false,
      sentenceBoundaryEnabled: false,
    },
  };
}

test("create/get/update/delete", () => {
  const { store } = tmpStore();
  const record = makeRecord("job-1");
  store.create(record);
  assert.equal(store.get("job-1").id, "job-1");
  store.update("job-1", { status: STATUS_SUCCEEDED });
  assert.equal(store.get("job-1").status, STATUS_SUCCEEDED);
  assert.equal(store.delete("job-1"), true);
  assert.equal(store.get("job-1"), undefined);
  assert.equal(store.delete("job-1"), false);
});

test("persistence across restarts", () => {
  const { dir } = tmpStore();
  const store1 = new JobStore(dir);
  store1.create(makeRecord("persist-1", STATUS_SUCCEEDED));
  const store2 = new JobStore(dir);
  store2.load();
  assert.equal(store2.get("persist-1").status, STATUS_SUCCEEDED);
});

test("mid-flight job marked failed on load", () => {
  const { dir } = tmpStore();
  const store1 = new JobStore(dir);
  store1.create(makeRecord("mid-flight", STATUS_RUNNING));
  const store2 = new JobStore(dir);
  store2.load();
  const record = store2.get("mid-flight");
  assert.equal(record.status, STATUS_FAILED);
  assert.equal(record.properties.error.code, "InternalServerError");
});

test("sweep removes expired jobs", () => {
  const { store } = tmpStore();
  const record = makeRecord("expired");
  // completed 800 hours ago, ttl 744
  record.lastActionDateTime = new Date(Date.now() - 800 * 3600 * 1000).toISOString();
  record.status = STATUS_SUCCEEDED;
  store.create(record);
  store.create(makeRecord("fresh", STATUS_SUCCEEDED));
  const removed = store.sweepExpired();
  assert.equal(removed, 1);
  assert.equal(store.get("expired"), undefined);
  assert.notEqual(store.get("fresh"), undefined);
});
