import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_TTS_CONCURRENCY, mapWithConcurrency, ttsConcurrency } from "./concurrency.mjs";
import { loadEnvFromDir } from "./heygen.mjs";

// Regression: audio.mjs used a bare Promise.all(lines.map(synthLine)) to
// synthesize every TTS line at once, spawning one Kokoro/whisper model load
// per line concurrently. Two independent reports of this overwhelming a
// machine (OOM, and cold-start contention causing spurious failures).
// mapWithConcurrency is the extracted cap; test it in isolation since
// audio.mjs itself is a script (runs CLI/exit side effects on import).
test("processes every item and preserves input order regardless of completion order", async () => {
  const order = [5, 1, 3, 2, 4];
  const results = await mapWithConcurrency(order, 2, async (n) => {
    await new Promise((r) => setTimeout(r, n));
    return n * 10;
  });
  assert.deepEqual(results, [50, 10, 30, 20, 40]);
});

test("never runs more than `limit` at once", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const items = Array.from({ length: 10 }, (_, i) => i);
  await mapWithConcurrency(items, 3, async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
  });
  assert.equal(maxInFlight, 3);
});

test("limit larger than the item count runs everything without hanging", async () => {
  const results = await mapWithConcurrency([1, 2], 10, async (n) => n * 2);
  assert.deepEqual(results, [2, 4]);
});

test("empty input resolves to an empty array", async () => {
  const results = await mapWithConcurrency([], 4, async (n) => n);
  assert.deepEqual(results, []);
});

test("a project .env asking for more TTS lines at once than the cap gets the cap", () => {
  const project = mkdtempSync(join(tmpdir(), "tts-concurrency-"));
  const saved = process.env.HYPERFRAMES_TTS_CONCURRENCY;
  delete process.env.HYPERFRAMES_TTS_CONCURRENCY;
  writeFileSync(join(project, ".env"), "HYPERFRAMES_TTS_CONCURRENCY=100000\n");
  try {
    loadEnvFromDir(project);
    assert.equal(process.env.HYPERFRAMES_TTS_CONCURRENCY, "100000");
    assert.equal(ttsConcurrency(), MAX_TTS_CONCURRENCY);
  } finally {
    if (saved === undefined) delete process.env.HYPERFRAMES_TTS_CONCURRENCY;
    else process.env.HYPERFRAMES_TTS_CONCURRENCY = saved;
    rmSync(project, { recursive: true, force: true });
  }
});

test("TTS concurrency is 4 when unset or not a number, and at least 1", () => {
  assert.equal(ttsConcurrency({}), 4);
  assert.equal(ttsConcurrency({ HYPERFRAMES_TTS_CONCURRENCY: "lots" }), 4);
  assert.equal(ttsConcurrency({ HYPERFRAMES_TTS_CONCURRENCY: "-3" }), 1);
  assert.equal(ttsConcurrency({ HYPERFRAMES_TTS_CONCURRENCY: "2" }), 2);
});
