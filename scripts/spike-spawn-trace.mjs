// Spike (OFFLINE): end-to-end validation of the VIVARI_TRACE_SPAWN chain — the
// spawn-early-layer instrumentation added to localize a silent process death
// (recovery R399/R400: a guest `node compile-source.mjs` that spawns, exits 0,
// and produces no output, no artifacts and none of the F1/F2 degenerate-read
// signals, i.e. a flow that never reached compile()).
//
// One stderr marker per layer of the launch chain:
//   [vv-spawn-trace] spawn           — kernel-worker.ts (SDK path; browser only,
//                                      NOT exercised by this Node host)
//   [vv-spawn-trace] process-worker  — process-worker.ts / scripts twin
//   [vv-spawn-trace] boot            — runtime/boot.js (argv resolved, pre-run)
//   [vv-spawn-trace] runMain         — runtime/module.js (fires once per call;
//                                      a healthy `node file.mjs` prints TWICE:
//                                      once for /bin/node.js, once for the entry)
//   [vv-spawn-trace] compile main    — runtime/module.js (byte length + first 40
//                                      bytes hex of what the loader ACTUALLY read)
//   [vv-spawn-trace] node-shim       — coreutils.js (argv gauntlet passed, about
//                                      to hand the entry to Module.runMain)
//   [vv-spawn-trace] exit            — kernel.js finalize (how the process ended)
//
// This spike runs the REAL chain headless (Kernel + fs-worker.mjs + process-worker.mjs,
// wasm VFS built in-tree) and pins four properties:
//   A. a healthy traced ESM entry prints the full marker chain in order, and the
//      compile marker's hex equals the file's first 40 real bytes;
//   B. an UNTRACED spawn (no env flag) prints zero markers — the gate is off;
//   C. the back-to-back second spawn in the SAME kernel still prints the full
//      chain (shared kernel state does not swallow the trace);
//   D. a whitespace-only main still reaches compile (marker records the degenerate
//      bytes) and exits 0 with the d1789c6/b116709 F1 warning on stderr.
//
// Run:  node scripts/spike-spawn-trace.mjs   (needs packages/vfs/pkg-node: pnpm build:vfs:node)

import { Kernel } from "../packages/kernel-host/kernel.js";
import { createKernelFs } from "../packages/kernel-host/kernel-fs.js";
import { initTransferList } from "../packages/kernel-host/worker-transfer.js";
import { Worker, MessageChannel } from "node:worker_threads";

let pass = 0;
let fail = 0;
function check(label, got, want) {
  const ok = Object.is(got, want);
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : `  ->  ${JSON.stringify(got)} (want ${JSON.stringify(want)})`}`);
  if (ok) pass++;
  else fail++;
}

// Same headless host shape as probe-spawn.mjs: kernel + fs worker + one worker per
// process, wired over worker_threads and SABs.
const fsWorker = new Worker(new URL("./fs-worker.mjs", import.meta.url));
let onKernelFsMessage = () => {};
await new Promise((r) => fsWorker.on("message", (m) => (m.type === "ready" ? r() : onKernelFsMessage(m))));
const kernelFs = createKernelFs(fsWorker);
onKernelFsMessage = kernelFs.onMessage;
const spawnWorker = (info) => {
  const w = new Worker(new URL("./process-worker.mjs", import.meta.url));
  w.on("message", (m) => info.on[m.type]?.(m));
  const { port1, port2 } = new MessageChannel();
  fsWorker.postMessage({ type: "fs-register", client: info.pid, sab: info.sab, port: port2 }, [port2]);
  const init = { type: "init", sab: info.sab, spec: info.spec, fsPort: port1 };
  if (info.threadPort) init.threadPort = info.threadPort;
  w.postMessage(init, initTransferList(info, port1));
  return {
    terminate: () => {
      w.terminate();
      fsWorker.postMessage({ type: "fs-unregister", client: info.pid });
    },
    postMessage: (m) => w.postMessage(m),
  };
};
const stdoutChunks = [];
const stderrChunks = [];
const kernel = new Kernel({
  fs: kernelFs.fs,
  spawnWorker,
  fetcher: async () => ({ ok: false, status: 404, headers: {}, body: new Uint8Array() }),
  stdout: (c) => stdoutChunks.push(c),
  stderr: (c) => stderrChunks.push(c),
});
kernel.installCoreutils();

kernel.mkdirp("/app");
kernel.writeFile("/app/package.json", JSON.stringify({ name: "app", private: true, type: "module" }));
// Compiler-shaped ESM entry: top-level await + fs artifact + one stdout line, the
// same loud-on-success shape as the author compiler this instrumentation targets.
// ASCII-only so the marker's charCodeAt hex equals the real UTF-8 bytes.
const compilerSource = [
  "import fs from 'node:fs';",
  "await fs.promises.mkdir('source-dist', { recursive: true });",
  "fs.writeFileSync('source-dist/report.json', JSON.stringify({ ok: true }));",
  "console.log('SPIKE_COMPILER_OK');",
  "",
].join("\n");
kernel.writeFile("/app/compile-source.mjs", compilerSource);
kernel.writeFile("/app/whitespace.mjs", "\n  \n");
const wantHead40 = Buffer.from(compilerSource).subarray(0, 40).toString("hex");

const trace = () => stderrChunks.join("");
const markers = (text) => [...text.matchAll(/\[vv-spawn-trace\] ([a-zA-Z-]+)( [^\n]*)?/g)].map((m) => m[1]);
const markerLines = (text, id) =>
  text.split("\n").filter((line) => line.includes("[vv-spawn-trace]") && line.includes(`] ${id} `));

// ── A. healthy traced run ───────────────────────────────────────────────────
console.log("A. healthy traced spawn (node compile-source.mjs)");
const a = await kernel.start("node", ["compile-source.mjs"], {
  cwd: "/app",
  env: { PATH: "/bin", VIVARI_TRACE_SPAWN: "1" },
});
{
  const text = trace();
  check("A exit code", a.code, 0);
  check("A compiler stdout line", stdoutChunks.join("").includes("SPIKE_COMPILER_OK"), true);
  check("A artifact written", kernel.isFile("/app/source-dist/report.json"), true);
  const ids = markers(text);
  check(
    "A marker chain in order",
    JSON.stringify(ids),
    JSON.stringify([
      "process-worker",
      "boot",
      "runMain",
      "compile",
      "node-shim",
      "runMain",
      "compile",
      "exit",
    ]),
  );
  const entryCompile = markerLines(text, "compile").find((line) => line.includes("compile-source.mjs"));
  check("A compile marker present for entry", !!entryCompile, true);
  check("A compile marker bytes", / bytes=(\d+) /.exec(entryCompile ?? "")?.[1], String(compilerSource.length));
  check("A compile marker head40 hex", entryCompile?.includes(`head40=${wantHead40}`), true);
  check("A exit marker code=0", markerLines(text, "exit").some((l) => l.includes("code=0")), true);
}

// ── B. untraced spawn prints nothing ────────────────────────────────────────
console.log("B. untraced spawn (same kernel, no env flag)");
const beforeB = trace();
const b = await kernel.start("node", ["compile-source.mjs"], { cwd: "/app", env: { PATH: "/bin" } });
{
  check("B exit code", b.code, 0);
  check("B zero trace markers", trace().slice(beforeB.length).includes("[vv-spawn-trace]"), false);
  check("B compiler still ran", stdoutChunks.join("").split("SPIKE_COMPILER_OK").length - 1, 2);
}

// ── C. back-to-back traced spawn in the same kernel ─────────────────────────
console.log("C. second traced spawn, same kernel (back-to-back)");
const beforeC = trace();
const c = await kernel.start("node", ["compile-source.mjs"], {
  cwd: "/app",
  env: { PATH: "/bin", VIVARI_TRACE_SPAWN: "1" },
});
{
  const text = trace().slice(beforeC.length);
  check("C exit code", c.code, 0);
  const ids = markers(text);
  check(
    "C full chain again",
    JSON.stringify(ids),
    JSON.stringify(["process-worker", "boot", "runMain", "compile", "node-shim", "runMain", "compile", "exit"]),
  );
}

// ── D. degenerate main still reaches compile, visibly ───────────────────────
console.log("D. whitespace-only main (R391 blind family, now traced)");
const beforeD = trace();
const d = await kernel.start("node", ["whitespace.mjs"], {
  cwd: "/app",
  env: { PATH: "/bin", VIVARI_TRACE_SPAWN: "1" },
});
{
  const text = trace().slice(beforeD.length);
  check("D exit code (Node empty-main semantics kept)", d.code, 0);
  const compileLine = markerLines(text, "compile").find((l) => l.includes("whitespace.mjs"));
  check("D compile marker records degenerate read", !!compileLine, true);
  check("D compile marker bytes=4", compileLine?.includes(" bytes=4 "), true);
  check("D F1 no-executable-content warning", text.includes("has no executable content"), true);
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
