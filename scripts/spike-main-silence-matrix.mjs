// Spike (OFFLINE): the main-module SILENCE matrix — which entry-file reads can
// still produce the "exit 0, zero output, zero artifacts" phantom after d1789c6,
// and which become loud.
//
// Why this exists: Run 1d2 (recovery R390) used the d1789c6 warning
// (`Warning: empty main module`, packages/runtime/module.js compile()) as a
// NEGATIVE instrument — "no warning on stderr ⇒ the main module never reached
// compile()". That inference is only valid for an EXACTLY-empty read. compile()
// warns when `source.length === 0 && module.main`; a WHITESPACE-only or
// COMMENT-only main is non-empty, stays silent (Node semantics), and still
// produces the complete phantom signature under a fully current bundle:
//   empty/whitespace source → transpileEsm(source) returns null (decided by
//   SYNTAX only — esm.js:552-560 — regardless of the .mjs extension or
//   package.json "type") → plain CJS wrapper whose body does nothing →
//   runMain returns {} → no pending main promise → the runtime's loop runs dry
//   → exit code 0, no stdout, no stderr, no artifacts.
// This spike pins that boundary as an executable decision table so a run log
// can be read against it mechanically:
//
//   observed (main module)                  | class                      | signal
//   ----------------------------------------+----------------------------+----------
//   reads "" (exactly empty)                | R-C CERTIFIED absent       | stderr warning
//   reads "\uFEFF" (BOM-only)               | R-C CERTIFIED absent       | stderr warning
//   reads whitespace / comments / shebang   | R-C BLIND (phantom!)       | silent, exit 0
//   reads a mid-token truncation            | LOUD                       | SyntaxError
//   reads a statement-boundary truncation   | R-C BLIND if no side effects | silent, exit 0
//   file missing                            | LOUD                       | MODULE_NOT_FOUND
//   full real compiler source               | LOUD                       | stdout line + artifacts
//
// createModuleSystem runs over host Node's fs, so this exercises the shipped
// loader with no kernel and no Wasm — same tier as spike-empty-main.mjs.
//
// Run:  node scripts/spike-main-silence-matrix.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModuleSystem } from "../packages/runtime/module.js";

let pass = 0;
let fail = 0;
function check(label, got, want) {
  const ok = got === want;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}  ->  ${JSON.stringify(got)}`);
  if (ok) pass++;
  else {
    fail++;
    console.log(`       expected ${JSON.stringify(want)}`);
  }
}

// Capture what a runMain call writes, swapping BOTH stream writes so a
// regression that moves the warning to stdout (or drops it entirely) is caught.
const originals = new Map();
const captureDuring = (fn) => {
  const captured = { stdout: "", stderr: "" };
  for (const stream of ["stdout", "stderr"]) {
    if (!originals.has(stream)) originals.set(stream, process[stream].write.bind(process[stream]));
    process[stream].write = (chunk) => {
      captured[stream] += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    };
  }
  let threw = null;
  let ret;
  try {
    ret = fn();
  } catch (err) {
    threw = err;
  } finally {
    for (const stream of ["stdout", "stderr"]) process[stream].write = originals.get(stream);
  }
  return { ret, threw, ...captured };
};

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vv-silence-matrix-")));
const write = (rel, body) => {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
  return abs;
};

// One fresh module system per case: a cached main never recompiles, so each
// scenario needs its own cache (runMain's else-branch reuses it verbatim).
// The stub `builtins` answers 'node:fs'-style ids so a statement-boundary
// truncation case can resolve its imports like it would inside the kernel.
const STUB_BUILTINS = { fs: {}, "node:fs": {}, crypto: {}, "node:crypto": {} };
const system = () =>
  createModuleSystem({
    fs,
    path,
    builtins: STUB_BUILTINS,
    process,
    nodeModules: { has: () => false, require: () => ({}), internalBinding: () => ({}) },
  });
const warningFor = (abs) => `Warning: main module ${abs} has no executable content (`;

// The head of the real guest compiler (experiments/dsh-versioned-workers/
// vivari-source-compiler.mjs) — used for the truncation cases.
const REAL_HEAD = "import fs from 'node:fs'\nimport { createHash } from 'node:crypto'\n";

try {
  console.log("\n== [silence-matrix] classes the d1789c6 warning CERTIFIES absent ==");
  {
    const abs = write("empty/main.mjs", "");
    const run = captureDuring(() => system().runMain(abs));
    check("exactly-empty main warns on stderr", run.stderr.startsWith(warningFor(abs)), true);
    check("…and stays a success (no pending main)", system().isMainPending(), false);
  }
  {
    const abs = write("bom/main.mjs", "\uFEFF");
    const run = captureDuring(() => system().runMain(abs));
    check("BOM-only main warns (body empty after the strip)", run.stderr.startsWith(warningFor(abs)), true);
  }

  console.log("\n== [silence-matrix] classes the warning is BLIND to — full phantom under a current bundle ==");
  {
    const abs = write("blank/main.mjs", "\n   \n\t\n");
    const sys = system();
    const run = captureDuring(() => sys.runMain(abs));
    check("whitespace-only main now WARNS (F1 widened)", run.stderr.startsWith(warningFor(abs)), true);
    check("…stdout silent too", run.stdout, "");
    check("…no pending main (offline exit-0 shape)", sys.isMainPending(), false);
    check("…module loads as {}", JSON.stringify(sys.cache[abs] && sys.cache[abs].exports), "{}");
  }
  {
    const abs = write("comment/main.mjs", "// saved author compiler (placeholder)\n");
    const run = captureDuring(() => system().runMain(abs));
    check("comment-only main stays SILENT", run.stderr, "");
    check("…stdout silent too", run.stdout, "");
  }
  {
    const abs = write("shebang/main.mjs", "#!/usr/bin/env node\n");
    const run = captureDuring(() => system().runMain(abs));
    check("shebang-only main stays SILENT (comment body)", run.stderr, "");
  }
  {
    // A truncation that happens to end at a statement boundary parses fine and
    // has no side effects — also a silent phantom, in the same blind class.
    const abs = write("boundary/main.mjs", REAL_HEAD);
    const run = captureDuring(() => system().runMain(abs));
    check("statement-boundary truncation (valid prefix) is SILENT", run.stderr, "");
    check("…stdout silent too", run.stdout, "");
  }

  console.log("\n== [silence-matrix] classes that turn LOUD (phantom excluded by the loader itself) ==");
  {
    // A truncation that ends MID-TOKEN must fail to parse and name the file.
    const abs = write("midtoken/main.mjs", REAL_HEAD.slice(0, REAL_HEAD.length - 3));
    const run = captureDuring(() => system().runMain(abs));
    check("mid-token truncation THROWS (not silent)", run.threw !== null, true);
    check("…nothing on stdout", run.stdout, "");
    check("…no empty-main warning (source non-empty)", run.stderr, "");
  }
  {
    const run = captureDuring(() => system().runMain(path.join(root, "missing/main.mjs")));
    check("missing entry THROWS MODULE_NOT_FOUND", run.threw && run.threw.code === "MODULE_NOT_FOUND", true);
  }
  {
    // The real compiler body always announces itself — a full read cannot be
    // silent. Pinned with a side-effecting main whose output goes to stdout.
    const abs = write("sideeffect/main.mjs", "process.stdout.write('vivari-source-built\\n')\n");
    const run = captureDuring(() => system().runMain(abs));
    check("side-effecting main PRINTS and cannot be a phantom", run.stdout, "vivari-source-built\n");
    check("…and warns nothing", run.stderr, "");
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

const ok = fail === 0;
console.log(`\nRESULT: ${ok ? `PASS — ${pass} cases` : `FAIL — ${fail}/${pass + fail} cases`}`);
process.exit(ok ? 0 : 1);
