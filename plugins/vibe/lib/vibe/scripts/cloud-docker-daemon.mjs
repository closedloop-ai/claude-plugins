/** The storage drivers a cloud lane tries, in order, when it starts its own dockerd. */
export const DOCKER_DRIVERS = ["default", "vfs"];
/** The vfs daemon keeps its own data root, apart from state a failed default daemon left. */
export const VFS_DATA_ROOT = "/var/lib/vibe-docker-vfs";
const HUB_MIRROR = "--registry-mirror=https://mirror.gcr.io";
/** The identical Docker Hub smoke command used by both consumers. */
export const DOCKER_HELLO_WORLD = Object.freeze(["run", "--rm", "hello-world"]);
/** The Docker CLI reports limits as a registry code or an HTTP status. Compatible with grep -E. */
export const DOCKER_RATE_LIMIT_PATTERN = "toomanyrequests|(^|[^0-9])429([^0-9]|$)";
export const DOCKER_RATE_LIMIT = "CLOUD_DOCKER_RATE_LIMIT_FAILED";
const DAEMON_ARGUMENT = /^--[a-z][a-z0-9-]*(?:=[A-Za-z0-9._:/@%+,=-]+)?$/;

/**
 * The repository's own dockerd arguments, declared as `dockerDaemonArgs` next to `setupScript` in its provider's
 * cloud validation recipe. No provider data means no extra arguments. A value that is not one `--flag` or
 * `--flag=value` word is refused, so provider data can never add a shell word or a second command.
 */
export function providerDaemonArgs(recipe) {
  const args = recipe?.dockerDaemonArgs;
  if (args === undefined) return [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string" || !DAEMON_ARGUMENT.test(arg))) {
    throw new Error("cloudValidation.dockerDaemonArgs must be a list of --flag or --flag=value words");
  }
  return [...args];
}

/**
 * The one owner of a cloud dockerd's arguments for `driver`: the probe's measurement (cloud-capability-probe.mjs) and
 * the lane's start (cloud-validation-e2e.mjs `dockerStartCommand`) both build theirs here, so they cannot drift. The
 * probe adds only its private socket, exec root and pid file, and for the default driver its private data root on the
 * default data root's filesystem; the vfs data root is the lane's own.
 */
export function dockerDaemonArgs(driver, recipe) {
  if (!DOCKER_DRIVERS.includes(driver)) throw new Error(`unknown Docker storage driver ${driver}`);
  const args = providerDaemonArgs(recipe);
  // Honor configured mirrors first. Docker tries upstream Hub after its mirrors.
  if (!args.includes(HUB_MIRROR)) args.push(HUB_MIRROR);
  return [...args, ...(driver === "vfs" ? ["--data-root", VFS_DATA_ROOT, "--storage-driver", "vfs"] : [])];
}
