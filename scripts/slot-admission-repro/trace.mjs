// Records what the admission check of one lane process read. Loaded by --import, it changes no result.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const dir = process.env.ADMISSION_TRACE_DIR;
if (dir && /(?:lane-run-witness|check-worker)\.mjs$/.test(process.argv[1] ?? "")) {
  const calls = [];
  const began = performance.now();
  const say = value => typeof value === "string" ? value.slice(0, 700) : Array.isArray(value) ? value.map(item => item?.name ?? item) : value;
  const wrap = (owner, name, wanted) => {
    const original = owner[name];
    owner[name] = function (...args) {
      if (!wanted(args)) return original.apply(this, args);
      const at = Math.round((performance.now() - began) * 10) / 10;
      const target = name === "execFileSync" ? args.slice(0, 2).flat().join(" ") : String(args[0]);
      try {
        const value = original.apply(this, args);
        const entry = { at, ms: Math.round((performance.now() - began - at) * 10) / 10, call: name, target, value: say(value) };
        if (typeof value === "string" && target.endsWith(`-p${process.ppid}`) && !/slot-lock\.sh/.test(value)) entry.after = again(process.ppid);
        calls.push(entry);
        return value;
      } catch (error) {
        calls.push({ at, call: name, target, error: { code: error.code, status: error.status, signal: error.signal, message: String(error.message).slice(0, 200), stdout: say(error.stdout) } });
        throw error;
      }
    };
    Object.assign(owner[name], original);
  };
  const { execFileSync, spawnSync } = childProcess;
  const { readFileSync } = fs;
  /** What the kernel and a second ps say right after a read that did not show the slot's shell. */
  const again = pid => Object.fromEntries(Object.entries({
    cmdline: () => readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").slice(0, 200),
    stat: () => readFileSync(`/proc/${pid}/stat`, "utf8").slice(0, 260),
    status: () => readFileSync(`/proc/${pid}/status`, "utf8").split("\n").filter(line => /^(?:Name|State|PPid|VmRSS|VmSize)/.test(line)).join("; "),
    ps: () => execFileSync("ps", ["-o", "ppid=,args=", `-p${pid}`], { encoding: "utf8" }).slice(0, 200),
    psStderr: () => { const { status, signal, stderr } = spawnSync("ps", ["-o", "ppid=,args=", `-p${pid}`], { encoding: "utf8" }); return { status, signal, stderr }; },
  }).map(([name, read]) => { try { return [name, read()]; } catch (error) { return [name, `error ${error.code ?? error.message}`]; } }));
  const slotFile = ([file]) => /(?:-locks(?:$|\/)|^\/proc\/)/.test(String(file));
  wrap(childProcess, "execFileSync", ([file]) => file === "ps");
  wrap(childProcess, "spawnSync", ([file]) => file === "ps");
  wrap(fs, "readdirSync", slotFile);
  wrap(fs, "readFileSync", slotFile);
  syncBuiltinESMExports();
  process.once("exit", () => {
    let slots = {};
    try {
      for (const name of fs.readdirSync(process.env.SLOT_LOCK_DIR)) {
        slots[name] = {};
        for (const file of fs.readdirSync(path.join(process.env.SLOT_LOCK_DIR, name))) {
          slots[name][file] = fs.readFileSync(path.join(process.env.SLOT_LOCK_DIR, name, file), "utf8").trim();
        }
      }
    } catch (error) { slots.error = error.message; }
    calls.length = Math.min(calls.length, 400);
    fs.writeFileSync(path.join(dir, `${process.env.ADMISSION_TRACE_NAME}.json`),
      JSON.stringify({ pid: process.pid, ppid: process.ppid, cwd: process.cwd(), calls, slotsAtExit: slots }));
  });
}
