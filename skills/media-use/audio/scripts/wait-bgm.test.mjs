import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./wait-bgm.mjs", import.meta.url), "utf8");
const start = source.indexOf("function readTail(");
const end = source.indexOf("\nfunction detectFailure(", start);
function load(read) {
  return runInNewContext(`${source.slice(start, end)}; readTail`, {
    readFileSync: read,
    existsSync: () => true,
    statSync: () => {
      throw new Error("pathname stat must not precede log read");
    },
  });
}

test("reads a log once without a separate pathname check", () => {
  let calls = 0;
  const read = load((path, encoding) => {
    calls++;
    assert.equal(path, "renderer.log");
    assert.equal(encoding, "utf8");
    return "prefix\nRuntimeError: failed";
  });
  assert.equal(read("renderer.log", 20), "RuntimeError: failed");
  assert.equal(calls, 1);
});

test("preserves UTF-16 character tail boundaries and zero-length tails", () => {
  const txt = "🎵日本語".repeat(2000);
  const read = load(() => txt);
  assert.equal(read("log"), txt.slice(-6000));
  assert.equal(read("log", 0), "");
});

for (const code of ["ENOENT", "ENOTDIR"]) {
  test(`a log removed during polling is absent (${code})`, () => {
    const read = load(() => {
      throw Object.assign(new Error(code), { code });
    });
    assert.equal(read("log"), "");
  });
}

test("preserves unexpected read errors", () => {
  const error = Object.assign(new Error("denied"), { code: "EACCES" });
  assert.throws(
    () =>
      load(() => {
        throw error;
      })("log"),
    (caught) => caught === error,
  );
});

test("empty log path does not access the filesystem", () => {
  assert.equal(
    load(() => {
      throw new Error("unexpected read");
    })(""),
    "",
  );
});

test("records locally made music as generated once it is ready", () => {
  const dir = mkdtempSync(join(tmpdir(), "mu-wait-bgm-"));
  try {
    mkdirSync(join(dir, "assets/bgm"), { recursive: true });
    writeFileSync(join(dir, "assets/bgm/track.wav"), "generated music");
    writeFileSync(
      join(dir, "audio_meta.json"),
      JSON.stringify({
        bgm: { path: "assets/bgm/track.wav" },
        bgm_pending: true,
        bgm_provider: "musicgen",
        bgm_mode: "detached-single",
      }),
    );
    const script = new URL("./wait-bgm.mjs", import.meta.url).pathname;
    const args = ["--audio-meta", join(dir, "audio_meta.json"), "--hyperframes", dir];

    const run = spawnSync(process.execPath, [script, ...args, "--timeout-ms", "1000"], {
      encoding: "utf8",
    });

    assert.equal(run.status, 0, run.stderr);
    const records = readFileSync(join(dir, ".media/manifest.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      records.map(({ path, type, source, provenance }) => [
        path,
        type,
        source,
        provenance.provider,
      ]),
      [["assets/bgm/track.wav", "bgm", "generated", "musicgen"]],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const SECRET = "HEYGEN_API_KEY=secret-value-from-outside";
const DEAD_PID = 2147483646;

function sandbox(body) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mu-wait-bgm-contain-")));
  const project = join(root, "project");
  const outside = join(root, "outside");
  mkdirSync(project);
  mkdirSync(outside);
  writeFileSync(join(outside, "credentials"), `${SECRET}\n`);
  try {
    return body({ root, project, outside });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function waitBgm(project, meta, hyperframes = project) {
  writeFileSync(
    join(project, "audio_meta.json"),
    JSON.stringify({ bgm_pending: true, bgm_pid: DEAD_PID, bgm_provider: "musicgen", ...meta }),
  );
  const script = new URL("./wait-bgm.mjs", import.meta.url).pathname;
  const run = spawnSync(
    process.execPath,
    [
      script,
      "--audio-meta",
      join(project, "audio_meta.json"),
      "--hyperframes",
      hyperframes,
      "--timeout-ms",
      "0",
    ],
    { encoding: "utf8", cwd: project },
  );
  assert.equal(run.status, 0, run.stderr);
  const raw = readFileSync(join(project, "bgm_status.json"), "utf8");
  return { raw, status: JSON.parse(raw) };
}

const TRACK = "assets/bgm/track.wav";

for (const [name, log] of [
  ["an absolute path", (outside) => join(outside, "credentials")],
  ["a relative path that climbs out", () => "../outside/credentials"],
]) {
  test(`a log at ${name} outside the project is never copied into the status`, () =>
    sandbox(({ project, outside }) => {
      const { raw, status } = waitBgm(project, {
        bgm: { path: TRACK },
        bgm_log: log(outside),
      });
      assert.equal(status.ready, false);
      assert.ok(!raw.includes(SECRET), raw);
    }));
}

test("a log symlinked to a file outside the project is never copied into the status", () =>
  sandbox(({ project, outside }) => {
    mkdirSync(join(project, "assets/bgm"), { recursive: true });
    symlinkSync(join(outside, "credentials"), join(project, "assets/bgm/bgm.log"));
    const { raw, status } = waitBgm(project, {
      bgm: { path: TRACK },
      bgm_log: join(project, "assets/bgm/bgm.log"),
    });
    assert.equal(status.ready, false);
    assert.ok(!raw.includes(SECRET), raw);
  }));

test("a log hard linked to a file outside the project is never copied into the status", () =>
  sandbox(({ project, outside }) => {
    mkdirSync(join(project, "assets/bgm"), { recursive: true });
    linkSync(join(outside, "credentials"), join(project, "assets/bgm/bgm.log"));
    const { raw, status } = waitBgm(project, {
      bgm: { path: TRACK },
      bgm_log: join(project, "assets/bgm/bgm.log"),
    });
    assert.equal(status.ready, false);
    assert.ok(!raw.includes(SECRET), raw);
  }));

test("an assets folder symlinked outside the project gives no music and copies no log", () =>
  sandbox(({ project, outside }) => {
    mkdirSync(join(outside, "bgm"));
    writeFileSync(join(outside, "bgm/track.wav"), "music elsewhere");
    writeFileSync(join(outside, "bgm/bgm.log"), `${SECRET}\n`);
    symlinkSync(outside, join(project, "assets"));
    const { raw, status } = waitBgm(project, {
      bgm: { path: TRACK },
      bgm_log: join(project, "assets/bgm/bgm.log"),
    });
    assert.equal(status.ready, false);
    assert.ok(!raw.includes(SECRET), raw);
  }));

test("a track path that climbs out of the project is never ready", () =>
  sandbox(({ project, outside }) => {
    writeFileSync(join(outside, "track.wav"), "music elsewhere");
    const { status } = waitBgm(project, { bgm: { path: "../outside/track.wav" } });
    assert.equal(status.ready, false);
  }));

test("an assets folder symlinked inside the project keeps its music", () =>
  sandbox(({ project }) => {
    mkdirSync(join(project, "store/bgm"), { recursive: true });
    writeFileSync(join(project, "store/bgm/track.wav"), "music");
    symlinkSync(join(project, "store"), join(project, "assets"));
    const { status } = waitBgm(project, {
      bgm: { path: TRACK },
      bgm_log: join(project, "assets/bgm/bgm.log"),
    });
    assert.equal(status.status, "ready");
  }));

test("a finished track is ready when the log was recorded under another spelling of the project", () =>
  sandbox(({ root, project }) => {
    mkdirSync(join(project, "assets/bgm"), { recursive: true });
    writeFileSync(join(project, "assets/bgm/track.wav"), "music");
    symlinkSync(project, join(root, "alias"));
    const { status } = waitBgm(project, {
      bgm: { path: TRACK },
      bgm_log: join(root, "alias/assets/bgm/bgm.log"),
    });
    assert.equal(status.status, "ready");
  }));

test("a finished track is ready when the project moved after the log path was recorded", () =>
  sandbox(({ root, project }) => {
    mkdirSync(join(project, "assets/bgm"), { recursive: true });
    writeFileSync(join(project, "assets/bgm/track.wav"), "music");
    const { status } = waitBgm(project, {
      bgm: { path: TRACK },
      bgm_log: join(root, "old-home/assets/bgm/bgm.log"),
    });
    assert.equal(status.status, "ready");
  }));

test("a log recorded under another spelling of the project is still read", () =>
  sandbox(({ root, project }) => {
    mkdirSync(join(project, "assets/bgm"), { recursive: true });
    writeFileSync(join(project, "assets/bgm/bgm.log"), "loading\nRuntimeError: CUDA out of memory\n");
    symlinkSync(project, join(root, "alias"));
    const { status } = waitBgm(project, {
      bgm: { path: TRACK },
      bgm_log: join(root, "alias/assets/bgm/bgm.log"),
    });
    assert.equal(status.status, "failed");
    assert.match(status.error_tail, /RuntimeError: CUDA out of memory/);
  }));

test("a renderer that exited without a track is failed with its project log tail", () =>
  sandbox(({ project }) => {
    mkdirSync(join(project, "assets/bgm"), { recursive: true });
    writeFileSync(join(project, "assets/bgm/bgm.log"), "loading model\n");
    const { status } = waitBgm(project, {
      bgm: { path: TRACK },
      bgm_log: join(project, "assets/bgm/bgm.log"),
    });
    assert.equal(status.status, "failed");
    assert.match(status.error_tail, /loading model/);
  }));

test("a missing project directory is reported with the path outside the format string", () => {
  const missing = join(tmpdir(), "mu-wait-bgm-missing-dir");
  const spy =
    "data:text/javascript," +
    encodeURIComponent(
      "console.error = (...args) => process.stderr.write(JSON.stringify(args) + '\\n');",
    );
  const script = new URL("./wait-bgm.mjs", import.meta.url).pathname;
  const run = spawnSync(
    process.execPath,
    ["--import", spy, script, "--audio-meta", join(missing, "audio_meta.json"), "--hyperframes", missing],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 1);
  const [format, ...rest] = JSON.parse(run.stderr.trim().split("\n").at(-1));
  assert.ok(!format.includes(missing), format);
  assert.ok(rest.some((arg) => String(arg).includes(missing)), run.stderr);
});
