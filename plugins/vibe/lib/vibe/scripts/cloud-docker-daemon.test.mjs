import assert from "node:assert/strict";
import test from "node:test";
import { dockerDaemonArgs, providerDaemonArgs } from "./cloud-docker-daemon.mjs";
import { dockerStartCommand } from "./cloud-validation-e2e.mjs";
import { dockerStartCommand as providerStartCommand } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-validation-e2e.mjs";

test("ISS-14874 AC-9 AC-5 the provider's daemon arguments reach both drivers, and none come without provider data", () => {
  const recipe = { dockerDaemonArgs: ["--registry-mirror=https://mirror.example.test", "--max-concurrent-downloads=2"] };
  assert.deepEqual(dockerDaemonArgs("default", recipe), ["--registry-mirror=https://mirror.example.test", "--max-concurrent-downloads=2"]);
  assert.deepEqual(dockerDaemonArgs("vfs", recipe),
    ["--registry-mirror=https://mirror.example.test", "--max-concurrent-downloads=2", "--data-root", "/var/lib/vibe-docker-vfs", "--storage-driver", "vfs"]);
  assert.deepEqual(dockerDaemonArgs("default", {}), [], "a plain dockerd");
  assert.deepEqual(dockerDaemonArgs("vfs", {}), ["--data-root", "/var/lib/vibe-docker-vfs", "--storage-driver", "vfs"]);
  assert.deepEqual(providerDaemonArgs(undefined), []);
  assert.throws(() => dockerDaemonArgs("overlay2", recipe), /unknown Docker storage driver overlay2/);
});

test("ISS-14874 AC-9 provider daemon arguments that are not one --flag or --flag=value word are refused before any start", () => {
  for (const bad of ["--registry-mirror=https://mirror.example.test", ["--registry-mirror=https://x.test; rm -rf /"], ["registry-mirror"], ["--flag value"],
    ["--flag=$(id)"], ["--flag='x'"], [1], ["--flag=a`b`"]]) {
    const recipe = { dockerDaemonArgs: bad };
    assert.throws(() => providerDaemonArgs(recipe), /cloudValidation\.dockerDaemonArgs must be a list of --flag or --flag=value words/, JSON.stringify(bad));
    assert.throws(() => dockerStartCommand(recipe), /dockerDaemonArgs/, "the lane start refuses it too");
  }
  assert.deepEqual(providerDaemonArgs({ dockerDaemonArgs: ["--debug", "--registry-mirror=https://mirror.example.test:5000/path"] }),
    ["--debug", "--registry-mirror=https://mirror.example.test:5000/path"]);
});

test("ISS-14874 AC-9 AC-5 the built provider's lane start passes its declared registry mirror to both dockerds, and vibe's own passes none", () => {
  const built = providerStartCommand();
  assert.ok(built.includes(`dockerd '--registry-mirror=https://mirror.gcr.io' >"$dd/$driver.log"`), "the default dockerd");
  assert.ok(built.includes(`dockerd '--registry-mirror=https://mirror.gcr.io' '--data-root' '/var/lib/vibe-docker-vfs' '--storage-driver' 'vfs' >"$dd/$driver.log"`),
    "the vfs dockerd");
  const generic = dockerStartCommand();
  assert.ok(generic.includes(`dockerd >"$dd/$driver.log"`) && generic.includes(`dockerd '--data-root' '/var/lib/vibe-docker-vfs' '--storage-driver' 'vfs' >"$dd/$driver.log"`),
    "vibe's own start runs both dockerds");
  assert.doesNotMatch(generic, /registry-mirror/);
});
