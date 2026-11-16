// Spike (OFFLINE): an async MAIN module must not be able to die as a phantom
// success — its evaluation rejection has to reach the runtime's exit path.
//
// The bug this pins (Run 1g-3, recovery R414): a main module with top-level
// await evaluates to a Promise (`module.evaluating`, module.js), and runMain
// registered it with a bare `.then(settle, settle)` whose rejection arm only
// cleared the `mainPendingPromise` bookkeeping. That bare handler CONSUMED the
// rejection — the host realm's unhandledRejection hook (the one path an escaped
// guest rejection has, index.js) never fired — and because the flag was cleared,
// the runtime's drain-time check (`stillSuspended = !entrySettled ||
// isMainPending()`) saw nothing and `finish(0)`ed in silence. A program whose
// real work happened AFTER its first await (the esbuild wasm build in
// compile-source.mjs) could fail and report as a clean, outputless, artifactless
// SUCCESS. The exit-13 "unsettled top-level await" warning (index.js) was never
// in play: it only has a window while the promise is STILL pending at drain, and
// the swallowing settle defeated exactly that.
//
// The fix, pinned here at the loader tier (the exit wiring itself belongs to the
// kernel tier — see run-spikes tiers, as in spike-empty-main):
//   - runMain keeps clearing the pending flag on settle, but on REJECTION also
//     records { error, promise, file } (only while THIS evaluating is still the
//     registered main — the last runMain call is the program, per the shim note
//     below);
//   - the record is exposed as consumeMainEvalRejection() for the exit path,
//     which reports it the way Node reports a failed top-level await (guest
//     hooks first, else print and exit 1).
//
// What must NOT move (spike-empty-main / silence-matrix semantics, re-proven
// here against the new code): a sync main and an empty main return exports, no
// pending promise, no record — the offline exit-0 shape is byte-identical. An
// async main that COMPLETES settles cleanly: pending clears, no record. The
// nested `node` shim shape (`/bin/node.js` hands the user's file to a second
// runMain and ignores the returned promise) is replicated exactly — that
// nesting is the shape Run 1g-3 actually failed in. An async main suspended
// forever keeps `isMainPending()` true with no record — that input belongs to
// the runtime's exit-13 warning, untouched by this fix.
//
// createModuleSystem runs over host Node's fs, so this exercises the shipped
// loader with no kernel and no Wasm — same tier as spike-empty-main.mjs.
//
// Run:  node scripts/spike-async-main-exit.mjs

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

// Capture what a runMain call writes, swapping BOTH stream writes so a marker
// that moved between streams (or vanished) is caught, not just one that changed
// its text. The window is async on purpose: an async main's post-await writes
// land during the microtask flush, so the swap must stay in place across the
// awaited callback, not just around the synchronous runMain call.
const originals = new Map();
const captureDuring = async (fn) => {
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
    ret = await fn();
  } finally {
    for (const stream of ["stdout", "stderr"]) process[stream].write = originals.get(stream);
  }
  return { ret, ...captured };
};

// The rejection (and any settlement) of a main promise is delivered on
// microtasks; a host macrotask boundary flushes everything queued so far.
const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
};

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vv-async-main-exit-")));
const write = (rel, body) => {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
  return abs;
};
// One fresh module system per case, exactly like spike-empty-main: a cached main
// never recompiles, and each scenario needs its own lifecycle record.
const system = () =>
  createModuleSystem({
    fs,
    path,
    builtins: {},
    process,
    nodeModules: { has: () => false, require: () => ({}), internalBinding: () => ({}) },
  });

try {
  // Guard the one API the fix adds, so a tree without it fails this spike with a
  // named reason instead of a TypeError mid-matrix.
  {
    const sys = system();
    if (typeof sys.consumeMainEvalRejection !== "function") {
      console.log("  FAIL consumeMainEvalRejection is missing — the async-main exit fix is not on this tree");
      console.log("\nRESULT: FAIL — 1/1 cases");
      process.exit(1);
    }
  }

  console.log("\n== [async-main] an async main that completes settles into the exit-0 shape ==");
  {
    const abs = write(
      "ok/main.mjs",
      'const a = await Promise.resolve("a");\n' +
        'const b = await Promise.resolve("b");\n' +
        'process.stdout.write("async-main-completed " + a + b + "\\n");\n' +
        "export const marker = a + b;\n",
    );
    const sys = system();
    let pendingRightAfter;
    let entryPromise;
    const run = await captureDuring(async () => {
      entryPromise = sys.runMain(abs);
      pendingRightAfter = sys.isMainPending();
      await flush();
    });
    check("runMain hands back the top-level-await promise", typeof entryPromise === "object" && entryPromise !== null && typeof entryPromise.then === "function", true);
    check("still pending right after the sync body suspended", pendingRightAfter, true);
    check("nothing recorded yet", sys.consumeMainEvalRejection(), null);
    check("pending flag cleared once the body finished", sys.isMainPending(), false);
    check("the body's post-await work ran", run.stdout, "async-main-completed ab\n");
    check("exports are complete for require() callers", sys.cache[abs].exports.marker, "ab");
    check("no rejection recorded for a completing main", sys.consumeMainEvalRejection(), null);
    check("stderr untouched", run.stderr, "");
  }

  console.log("\n== [async-main] the CJS-shaped async branch behaves identically ==");
  {
    // No import/export → `.cjs` is always the CommonJS wrapper → the top-level
    // await forces the async retry (module.js's non-ESM branch), same contract
    // as the ESM branch above it.
    const abs = write(
      "ok-cjs/main.cjs",
      "const v = await Promise.resolve(42);\nmodule.exports.v = v;\nprocess.stdout.write('cjs-async-completed ' + v + '\\n');\n",
    );
    const sys = system();
    let cjsEntryPromise;
    const run = await captureDuring(async () => {
      cjsEntryPromise = sys.runMain(abs);
      await flush();
    });
    check("the CJS async wrapper also yields a promise", typeof cjsEntryPromise === "object" && cjsEntryPromise !== null && typeof cjsEntryPromise.then === "function", true);
    check("pending cleared after completion", sys.isMainPending(), false);
    check("the body ran to its last line", run.stdout, "cjs-async-completed 42\n");
    check("module.exports survived the async evaluation", sys.cache[abs].exports.v, 42);
    check("no rejection recorded", sys.consumeMainEvalRejection(), null);
  }

  console.log("\n== [async-main] a rejecting async main leaves its ERROR, not silence ==");
  {
    // The esbuild.build shape: the awaited step itself rejects, so the body's
    // completion marker — stdout, artifacts — never happens.
    const abs = write(
      "reject/main.mjs",
      'await Promise.reject(new Error("async-main-rejected"));\nprocess.stdout.write("unreachable-after-await\\n");\n',
    );
    const sys = system();
    let entryPromise;
    const run = await captureDuring(async () => {
      entryPromise = sys.runMain(abs);
      await flush();
    });
    check("the entry hands back a pending promise", typeof entryPromise === "object" && entryPromise !== null && typeof entryPromise.then === "function", true);
    check("pending flag cleared by the rejection settle", sys.isMainPending(), false);
    check("the post-await work never ran (this WAS the old silent exit)", run.stdout, "");
    const record = sys.consumeMainEvalRejection();
    check("the rejection is recorded for the exit path", record !== null, true);
    check("…carrying the module's own error", record && record.error instanceof Error && record.error.message, "async-main-rejected");
    check("…naming the main module", record && record.file, abs);
    check("…binding the exact evaluation promise", record && record.promise, entryPromise);
    check("consuming clears the record", sys.consumeMainEvalRejection(), null);
  }

  console.log("\n== [async-main] the nested node-shim shape records the INNER main's rejection ==");
  {
    // The exact topology Run 1g-3 failed in: the runtime runs /bin/node.js, whose
    // sync body hands the user's file to a SECOND runMain call and ignores the
    // returned promise. The inner main is the program; the outer one is a shim.
    const inner = write(
      "shim-reject/inner.mjs",
      'await Promise.reject(new Error("inner-async-rejected"));\nprocess.stdout.write("inner-unreachable\\n");\n',
    );
    const shim = write("shim-reject/node.cjs", `globalThis.__vvSpikeRunMain(${JSON.stringify(inner)});\n`);
    const sys = system();
    globalThis.__vvSpikeRunMain = sys.runMain;
    try {
      let innerPendingRightAfter;
      const run = await captureDuring(async () => {
        const ret = sys.runMain(shim);
        innerPendingRightAfter = sys.isMainPending();
        await flush();
        return ret;
      });
      check("the shim itself is sync — exports, not a promise", typeof run.ret === "object" && run.ret !== null && !("then" in run.ret), true);
      // The nested runMain registered the INNER main before the shim's own
      // runMain read its (undefined) evaluating — the registered-main flag must
      // have survived the shim's return for the exit check to ever see it.
      check("the INNER main is registered as pending", innerPendingRightAfter, true);
      check("pending cleared by the inner rejection", sys.isMainPending(), false);
      check("the inner's post-await work never ran", run.stdout, "");
      const record = sys.consumeMainEvalRejection();
      check("the inner rejection is recorded (pre-fix: null — the phantom)", record !== null, true);
      check("…with the inner module's own error", record && record.error && record.error.message, "inner-async-rejected");
      check("…naming the INNER file, not the shim", record && record.file, inner);
      check("nothing reached stderr on either stream", run.stderr, "");
    } finally {
      delete globalThis.__vvSpikeRunMain;
    }
  }

  console.log("\n== [async-main] the nested shim with a COMPLETING inner main stays exit-0 ==");
  {
    const inner = write(
      "shim-ok/inner.mjs",
      'const v = await Promise.resolve("done");\nprocess.stdout.write("inner-completed " + v + "\\n");\nexport const v2 = v;\n',
    );
    const shim = write("shim-ok/node.cjs", `globalThis.__vvSpikeRunMain(${JSON.stringify(inner)});\n`);
    const sys = system();
    globalThis.__vvSpikeRunMain = sys.runMain;
    try {
      const run = await captureDuring(async () => {
        const ret = sys.runMain(shim);
        await flush();
        return ret;
      });
      check("shim returns exports (the runtime's `started` is not thenable)", typeof run.ret === "object" && run.ret !== null && !("then" in run.ret), true);
      check("pending cleared, nothing suspended", sys.isMainPending(), false);
      check("the inner async main ran to completion", run.stdout, "inner-completed done\n");
      check("inner exports complete", sys.cache[inner].exports.v2, "done");
      check("no rejection recorded — the exit-0 shape is intact", sys.consumeMainEvalRejection(), null);
    } finally {
      delete globalThis.__vvSpikeRunMain;
    }
  }

  console.log("\n== [async-main] a main suspended forever stays pending with NO record ==");
  {
    // `await new Promise(() => {})`: the loop will run dry under the real
    // runtime and its exit-13 branch ("unsettled top-level await") owns that
    // report. The rejection record must stay null — nothing failed.
    const abs = write('hang/main.mjs', 'await new Promise(() => {});\nprocess.stdout.write("unreachable\\n");\n');
    const sys = system();
    await captureDuring(async () => {
      sys.runMain(abs);
      await flush();
    });
    check("still pending after the flush", sys.isMainPending(), true);
    check("no rejection recorded for a quiet suspension", sys.consumeMainEvalRejection(), null);
  }

  console.log("\n== [async-main] sync and empty mains are byte-identical to before ==");
  {
    const syncAbs = write("sync/main.cjs", "module.exports.syncRan = true;\n");
    const sys = system();
    const run = await captureDuring(async () => sys.runMain(syncAbs));
    check("sync main returns exports, not a promise", typeof run.ret === "object" && run.ret !== null && !("then" in run.ret), true);
    check("no pending promise", sys.isMainPending(), false);
    check("no rejection record", sys.consumeMainEvalRejection(), null);
    check("the body ran synchronously", sys.cache[syncAbs].exports.syncRan, true);

    const emptyAbs = write("empty/main.cjs", "");
    const sys2 = system();
    const emptyRun = await captureDuring(async () => sys2.runMain(emptyAbs));
    check("empty main returns exports, not a promise", typeof emptyRun.ret === "object" && emptyRun.ret !== null && !("then" in emptyRun.ret), true);
    check("no pending promise", sys2.isMainPending(), false);
    check("no rejection record", sys2.consumeMainEvalRejection(), null);
    check("empty-main warning untouched (d1789c6 semantics)", emptyRun.stderr.startsWith("Warning: main module " + emptyAbs), true);
  }

  console.log("\n== [async-main] a fresh registration supersedes a stale record ==");
  {
    const rejected = write("stale/first.mjs", 'await Promise.resolve();\nthrow new Error("first-rejected");\n');
    const next = write("stale/second.cjs", "module.exports.second = true;\n");
    const sys = system();
    await captureDuring(async () => {
      sys.runMain(rejected);
      await flush();
    });
    check("first main's rejection recorded", sys.consumeMainEvalRejection() !== null, true);
    await captureDuring(async () => sys.runMain(next));
    check("a new main starts a clean lifecycle record", sys.consumeMainEvalRejection(), null);
    check("…and is not itself pending", sys.isMainPending(), false);
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

const ok = fail === 0;
console.log(`\nRESULT: ${ok ? `PASS — ${pass} cases` : `FAIL — ${fail}/${pass + fail} cases`}`);
process.exit(ok ? 0 : 1);
