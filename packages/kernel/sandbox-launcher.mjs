#!/usr/bin/env node
// Launcher that lets pi's RpcClient drive a quicksand-VM worker unchanged.
// RpcClient spawns: node <this file> --mode rpc --provider … --model … [--session-dir …] [--session …]
// We boot the sandbox through sandbox-driver.py and pipe stdio both ways, so the
// JSONL RPC protocol flows transparently. Guest paths replace host paths: the ticket
// dir is mounted at /work, hence session dir /work/session.
//
// Spec JSON arrives via env MASTRAPI_QS: { venvPy, driverPy, image, workspace, memory, cpus, gwPort, timeoutS, mounts, env }
import { spawn } from "node:child_process";
import { basename } from "node:path";

const spec = JSON.parse(process.env.MASTRAPI_QS ?? "");

// Keep only the session flags pi's supervisor passes through, rewritten to guest paths.
const guestArgs = ["--session-dir", "/work/session"];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--session" && argv[i + 1]) {
    guestArgs.push("--session", `/work/session/${basename(argv[++i])}`);
  }
}

spec.cmd = `node /usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/rpc-entry.js ${guestArgs.join(" ")}`;

const child = spawn(spec.venvPy, [spec.driverPy, JSON.stringify(spec)], {
  stdio: ["pipe", "pipe", "pipe"],
});

process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => child.kill(sig));
}
child.on("exit", (code, signal) => {
  process.exit(signal ? 1 : (code ?? 1));
});
