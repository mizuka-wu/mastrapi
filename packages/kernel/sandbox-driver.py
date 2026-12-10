"""Quicksand sandbox driver: transparent pi-RPC proxy over a hardware-isolated VM.

Node (kernel Supervisor) spawns one driver per sandboxed assignment. The driver's
own stdin/stdout speak the *same* pi JSONL-RPC protocol as `rpc-entry`, so
pi's RpcClient works unchanged on the host side. Everything inbound is forwarded
verbatim to the guest `rpc-entry` via quicksand's bidirectional execute() stream;
events are re-framed back with newline boundaries.

Sandbox posture (deny_all + gateway port-forward only): the worker can reach the
mastrapi ModelGW at http://10.0.2.101:<gw_port>/v1 and nothing else. The ticket
directory is 9p-mounted read-write.

Spec JSON (argv[1]):
  {
    "image": "/abs/path/to/saved-vm",       # quicksand save dir
    "workspace": "/abs/qs-workspace",
    "mounts": [["<host ticket dir>", "/work"]],
    "cwd": "/work",
    "cmd": "node /usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/rpc-entry.js --session-dir /work/session",
    "gwPort": 3470,
    "memory": "1536M", "cpus": 2, "timeoutS": 900,
    "env": {"PI_CODING_AGENT_DIR": "/work/.agentdir"}
  }
Extra env injected by the driver: MASTRAPI_GW=http://10.0.2.101:<gwPort>/v1
(host gateway reachable from the guest through the forward; the L1 model
configuration depends on this variable — configure the worker alias accordingly).
"""

import asyncio
import contextlib
import json
import queue
import signal
import sys
import threading

from quicksand import Forward, Guest, Host, Mount, Sandbox


def pump_stdin(q: "queue.Queue[bytes | None]") -> None:
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            q.put(None)
            return
        q.put(line)


async def main() -> int:
    spec = json.loads(sys.argv[1])
    gw_port = int(spec.get("gwPort", 3470))
    q: queue.Queue[bytes | None] = queue.Queue()
    threading.Thread(target=pump_stdin, args=(q,), daemon=True).start()

    async def input_chunks():
        loop = asyncio.get_running_loop()
        while True:
            chunk = await loop.run_in_executor(None, q.get)
            if chunk is None:
                return
            yield chunk

    def write_out(chunk: str) -> None:
        sys.stdout.buffer.write(chunk.encode("utf-8", "replace"))
        sys.stdout.buffer.flush()

    def write_err(chunk: str) -> None:
        sys.stderr.write(chunk)
        sys.stderr.flush()

    env = dict(spec.get("env", {}))
    env["MASTRAPI_GW"] = f"http://10.0.2.101:{gw_port}/v1"

    sandbox = Sandbox(
        image=spec["image"],
        workspace=spec.get("workspace"),
        memory=spec.get("memory", "1536M"),
        cpus=int(spec.get("cpus", 2)),
        port_forwards=[Forward(Guest(gw_port), Host(gw_port))],
        mounts=[Mount(h, g) for h, g in spec.get("mounts", [])],
    )
    await sandbox.start()
    try:
        result = await sandbox.execute(
            spec["cmd"],
            stdin=input_chunks(),
            on_stdout=write_out,
            on_stderr=write_err,
            env=env,
            cwd=spec.get("cwd", "/work"),
            timeout=float(spec.get("timeoutS", 900)),
        )
        return result.exit_code
    finally:
        await sandbox.stop()


async def run_with_cleanup() -> int:
    loop = asyncio.get_running_loop()
    task = asyncio.current_task()
    for sig in (signal.SIGTERM, signal.SIGINT):
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(sig, task.cancel)
    return await main()


if __name__ == "__main__":
    sys.exit(asyncio.run(run_with_cleanup()))
