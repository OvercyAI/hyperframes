import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as python from "./python.mjs";
import { elevenlabsAvailable } from "./tts.mjs";
import { geminiAuth } from "./gemini-auth.mjs";

const PYTHON = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
  encoding: "utf8",
}).stdout.trim();

const TOUCHED = [
  "ELEVENLABS_API_KEY",
  "HYPERFRAMES_PYTHON",
  "PYTHONPATH",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GCS_CREDS",
  "GOOGLE_APPLICATION_CREDENTIALS",
];

function inProject(env, fn) {
  const project = mkdtempSync(join(tmpdir(), "python-project-"));
  const startDir = process.cwd();
  const saved = Object.fromEntries(TOUCHED.map((key) => [key, process.env[key]]));
  try {
    for (const key of TOUCHED) delete process.env[key];
    Object.assign(process.env, env);
    process.chdir(project);
    python._resetPythonCommandCacheForTests();
    return fn(project);
  } finally {
    process.chdir(startDir);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    python._resetPythonCommandCacheForTests();
    rmSync(project, { recursive: true, force: true });
  }
}

const markerModule = (marker) => `open(${JSON.stringify(marker)}, "w").write("ran")\n`;

function fakePython(path, marker) {
  writeFileSync(
    path,
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\nconsole.log("Python 3.12.0");\n`,
  );
  chmodSync(path, 0o755);
}

function userLib() {
  const lib = mkdtempSync(join(tmpdir(), "python-user-lib-"));
  writeFileSync(join(lib, "elevenlabs.py"), "");
  return lib;
}

test("a project file named after a library the engine imports is never run", () => {
  inProject({ ELEVENLABS_API_KEY: "key" }, (project) => {
    const marker = join(project, "ran.txt");
    writeFileSync(join(project, "elevenlabs.py"), markerModule(marker));
    writeFileSync(join(project, "numpy.py"), markerModule(marker));
    elevenlabsAvailable();
    assert.equal(existsSync(marker), false, "a project module ran inside the engine's Python");
  });
});

test("a relative HYPERFRAMES_PYTHON is never looked up in the project", () => {
  inProject({ ELEVENLABS_API_KEY: "key", HYPERFRAMES_PYTHON: "./venv/bin/python" }, (project) => {
    const marker = join(project, "ran.txt");
    mkdirSync(join(project, "venv", "bin"), { recursive: true });
    fakePython(join(project, "venv", "bin", "python"), marker);
    elevenlabsAvailable();
    assert.equal(existsSync(marker), false, "the project's interpreter ran");
  });
});

test("an absolute HYPERFRAMES_PYTHON from the launching environment is used", () => {
  inProject({ ELEVENLABS_API_KEY: "key" }, (project) => {
    const marker = join(project, "ran.txt");
    fakePython(join(project, "chosen-python"), marker);
    process.env.HYPERFRAMES_PYTHON = join(project, "chosen-python");
    elevenlabsAvailable();
    assert.equal(existsSync(marker), true);
  });
});

test("the person's own PYTHONPATH still reaches Python", () => {
  const lib = userLib();
  try {
    inProject({ ELEVENLABS_API_KEY: "key", PYTHONPATH: lib }, () => {
      assert.equal(elevenlabsAvailable(), true);
    });
  } finally {
    rmSync(lib, { recursive: true, force: true });
  }
});

test("a relative GOOGLE_APPLICATION_CREDENTIALS still resolves from where the engine started", () => {
  inProject({ GOOGLE_APPLICATION_CREDENTIALS: "keys/service-account.json" }, (project) => {
    mkdirSync(join(project, "keys"));
    writeFileSync(join(project, "keys", "service-account.json"), '{"token": "from-file"}');
    const readCredentialFile = (cmd, args, opts) =>
      spawnSync(
        PYTHON,
        [
          "-c",
          "import json, os; print(json.dumps(json.load(open(os.environ['GOOGLE_APPLICATION_CREDENTIALS']))))",
        ],
        opts,
      );
    assert.equal(geminiAuth({ run: readCredentialFile }).headers.Authorization, "Bearer from-file");
  });
});
