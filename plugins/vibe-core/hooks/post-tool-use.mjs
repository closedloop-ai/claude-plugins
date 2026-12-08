#!/usr/bin/env node
// The shared PostToolUse hook and Claude's PostToolUseFailure hook use the same loader.
import { runEvent } from "./vibe-runtime.mjs";

await runEvent(process.argv[2] === "failure" ? "PostToolUseFailure" : "PostToolUse");
