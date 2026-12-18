import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const uid = process.getuid?.();
assert.ok(uid > 0, "the Docker capability lane must run as its non-root validation user");
const directory = mkdtempSync(path.join(tmpdir(), "vibe-compose-proof-"));
const compose = (...args) => execFileSync("docker", ["compose", ...args], {
  cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 180_000,
});

/** PostgreSQL's SSLRequest expects a one-byte S or N response, independently of database authentication. */
async function postgresReply(port) {
  const request = Buffer.alloc(8);
  request.writeUInt32BE(request.length);
  request.writeUInt32BE(80877103, 4);
  const socket = createConnection({ host: "127.0.0.1", port });
  try {
    return await new Promise((resolve, reject) => {
      socket.setTimeout(5_000, () => reject(new Error("PostgreSQL did not answer on 127.0.0.1")));
      socket.once("error", reject);
      socket.once("end", () => reject(new Error("PostgreSQL closed its connection before replying")));
      socket.once("connect", () => socket.write(request));
      socket.once("data", bytes => resolve(bytes.toString("ascii")));
    });
  } finally { socket.destroy(); }
}

try {
  writeFileSync(path.join(directory, "compose.yaml"), `services:
  postgres:
    image: postgres:16
    environment:
      POSTGRES_HOST_AUTH_METHOD: trust
    ports:
      - "127.0.0.1::5432"
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]
      interval: 2s
      timeout: 2s
      retries: 30
`);
  compose("up", "--detach", "--wait", "--wait-timeout", "90");
  const endpoint = compose("port", "postgres", "5432").trim();
  const port = /^127\.0\.0\.1:(\d+)$/.exec(endpoint)?.[1];
  assert.ok(port, `Compose did not publish a loopback endpoint: ${endpoint}`);
  assert.match(await postgresReply(Number(port)), /^[SN]$/);
  console.log(`DOCKER_COMPOSE_PROOF uid=${uid} PostgreSQL answered on ${endpoint}`);
} finally {
  try { compose("down", "--volumes"); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}
