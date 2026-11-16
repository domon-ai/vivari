// Spike (OFFLINE): an empty MAIN module must stay a silent SUCCESS — but not an
// unexplained one.
//
// Real Node runs an empty entry file and exits 0 having printed nothing, and so
// do we: compile() turns the empty source into a wrapper whose body does nothing,
// runMain returns the default exports, and (in the full runtime) the loop runs dry
// with no pending main promise, so run() finishes 0. That chain is exactly right.
//
// The regression this pins is the DIAGNOSTIC around it: compile() now writes one
// non-fatal line to stderr — `Warning: empty main module <filename>` — when the
// entry's source is truly empty. A silent exit-0-no-output is also the exact
// signature of a read/mount layer handing back empty bytes for a file that has
// content (a VFS read that succeeds with "" throws nothing anywhere below), which
// turns "my program did nothing" into an undebuggable phantom success. The
// warning keeps Node's empty = success semantics (exit code, stdout and required
// modules are untouched) and only removes the silence on the entry path.
//
// Boundaries pinned here, all strict:
//   - only a TRULY empty source warns (BOM-only counts — the executed body is
//     empty after the strip; shebang-only and whitespace/comment-only do not);
//   - a required module that is empty stays silent (`.main` is only ever set by
//     runMain, never on a require target);
//   - the line goes to stderr, once, naming the file, and runMain still returns
//     the exports object with no pending main promise — the offline form of the
//     runtime's exit-0 path (index.js run(): settled entry + dry loop → finish(0)).
// The end-to-end exit code through a real kernel boot belongs to the Wasm-VFS
// tier and is deliberately not re-proved here (see run-spikes.mjs tiers).
//
// createModuleSystem runs over host Node's fs, so this exercises the shipped
// loader with no kernel and no Wasm.
//
// Run:  node scripts/spike-empty-main.mjs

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
// regression that moves the warning to stdout (or drops it entirely) is caught,
// not just one that changes its text. The swap window covers ONLY the call under
// test — the spike's own narration must not flow into the capture.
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
  let ret;
  try {
    ret = fn();
  } finally {
    for (const stream of ["stdout", "stderr"]) process[stream].write = originals.get(stream);
  }
  return { ret, ...captured };
};

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vv-empty-main-")));
const write = (rel, body) => {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
  return abs;
};
// One fresh module system per case: a cached main never recompiles, so each
// scenario needs its own cache (runMain's else-branch reuses it verbatim).
const system = () =>
  createModuleSystem({
    fs,
    path,
    builtins: {},
    process,
    nodeModules: { has: () => false, require: () => ({}), internalBinding: () => ({}) },
  });
const warningFor = (abs) => `Warning: main module ${abs} has no executable content (`;

try {
  console.log("\n== [empty-main] an empty entry stays a success — and now says why ==");
  {
    const abs = write("empty/main.js", "");
    const sys = system();
    const { ret, stdout, stderr } = captureDuring(() => sys.runMain(abs));
    check("runMain returns the exports object, not a throw", typeof ret === "object" && ret !== null && !("then" in ret), true);
    check("no main promise left pending (the runtime's exit-0 path)", sys.isMainPending(), false);
    check("module still marked loaded (Node semantics unchanged)", sys.cache[abs] && sys.cache[abs].loaded, true);
    check("exactly one warning line on stderr", stderr.startsWith(warningFor(abs)) && stderr.endsWith(" bytes)\n") && stderr.split("\n").length === 2, true);
    check("…naming the entry file", stderr.includes(abs), true);
    check("stdout untouched", stdout, "");
  }

  console.log("\n== [empty-main] a content entry is untouched — no warning, body runs ==");
  {
    const abs = write("content/main.js", "module.exports.ran = true;\n");
    const sys = system();
    const { stdout, stderr } = captureDuring(() => sys.runMain(abs));
    check("no warning for a non-empty main", stderr, "");
    check("the body actually ran", sys.cache[abs].exports.ran, true);
    check("stdout untouched", stdout, "");
  }

  console.log("\n== [empty-main] an empty REQUIRED module stays silent ==");
  {
    const abs = write("dep/main.js", "module.exports.dep = require('./dep.js');\n");
    write("dep/dep.js", "");
    const sys = system();
    const { stdout, stderr } = captureDuring(() => sys.runMain(abs));
    check("no warning when only a required module is empty", stderr, "");
    check("the empty dep still loaded as {}", JSON.stringify(sys.cache[path.join(root, "dep/dep.js")].exports), "{}");
    check("stdout untouched", stdout, "");
  }

  console.log("\n== [empty-main] the empty boundary is exact ==");
  {
    // BOM-only: after the strip the executed body is empty → warns.
    const bom = write("bom/main.js", "\uFEFF");
    const bomRun = captureDuring(() => system().runMain(bom));
    check("BOM-only main warns (executed body is empty)", bomRun.stderr.startsWith(warningFor(bom)), true);

    // Shebang-only: neutralizes to a comment, non-empty source → silent, like Node.
    const shebang = write("shebang/main.js", "#!/usr/bin/env node\n");
    const shebangRun = captureDuring(() => system().runMain(shebang));
    check("shebang-only main stays silent (comment body, not empty)", shebangRun.stderr, "");

    // Whitespace-only: non-empty source → silent. The warning is strictly for the
    // truly-empty read, not a style opinion about blank files.
    const blank = write("blank/main.js", "\n\n");
    const blankRun = captureDuring(() => system().runMain(blank));
    check("whitespace-only main now warns (F1 widened)", blankRun.stderr.startsWith(warningFor(blank)), true);
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

const ok = fail === 0;
console.log(`\nRESULT: ${ok ? `PASS — ${pass} cases` : `FAIL — ${fail}/${pass + fail} cases`}`);
process.exit(ok ? 0 : 1);
