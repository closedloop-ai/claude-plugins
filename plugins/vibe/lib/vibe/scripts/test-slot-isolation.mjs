import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Importing this gives the test process its own slot-lock directory, so no test reads or waits on another run's machine-wide heavy fence or stack lock.
const root = mkdtempSync(path.join(tmpdir(), "slot-isolation-"));
process.env.SLOT_LOCK_DIR = root;
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
