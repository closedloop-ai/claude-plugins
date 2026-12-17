import { createHash } from "node:crypto";

const HOST_KEY = /^[A-Z_][A-Z0-9_]*$/;

/** The pinned provider's identity declaration is the sole source of host values a managed E2E lane can receive. */
export function e2eIdentityKeys(recipe, { requiredOnly = false } = {}) {
  const declared = Array.isArray(recipe?.containerIdentity) ? recipe.containerIdentity : [];
  const keys = [recipe?.identityKey, recipe?.sandboxOrgIdentityKey, ...declared
    .filter(entry => !requiredOnly || entry?.required !== false)
    .map(entry => typeof entry === "string" ? entry : entry?.name)];
  return [...new Set(keys.filter(key => typeof key === "string" && HOST_KEY.test(key)))];
}

/** Read only named, present values. An explicitly empty value differs from an unset one. */
export function e2eIdentityEnvironment(keys, host = process.env) {
  return Object.fromEntries(keys.filter(key => typeof key === "string" && HOST_KEY.test(key) &&
    Object.hasOwn(host, key) && typeof host[key] === "string")
    .map(key => [key, host[key]]));
}

/** A whitespace-only value cannot authenticate. Keep the predicate shared by the probe and the web parent process. */
const hasIdentity = (host, key) => Object.hasOwn(host, key) && typeof host[key] === "string" && host[key].trim() !== "";

/** Return the names of required keys the web stack cannot use from this host. */
export function missingE2eIdentity(recipe, host = process.env) {
  return e2eIdentityKeys(recipe, { requiredOnly: true }).filter(key => !hasIdentity(host, key));
}

const identityDigest = keys => createHash("sha256").update(keys.join("\0")).digest("hex").slice(0, 16);

/** A names-only witness fits in the existing capability record, which has room for 32 presence bits. */
export function measureE2eIdentity(recipe, host = process.env) {
  const keys = e2eIdentityKeys(recipe, { requiredOnly: true }).sort();
  if (!keys.length || keys.length > 32) return null;
  const present = keys.reduce((mask, key, index) => mask + (hasIdentity(host, key) ? 2 ** index : 0), 0);
  return { declaration: identityDigest(keys), present };
}

/** Project only the two fields accepted from a hosted capability measurement. */
export function e2eIdentityMeasurement(value) {
  if (typeof value?.declaration !== "string" || !/^[a-f0-9]{16}$/.test(value.declaration) || value.declaration === "0000000000000000" ||
      !Number.isSafeInteger(value.present) || value.present < 0 || value.present > 0xffff_ffff) return null;
  return { declaration: value.declaration, present: value.present };
}

/** Report presence only when the hosted witness attests the exact current set of required names. */
export function e2eIdentityPresence(recipe, measurement) {
  const keys = e2eIdentityKeys(recipe, { requiredOnly: true }).sort();
  const verified = keys.length <= 32 && measurement?.declaration === identityDigest(keys) &&
    Number.isSafeInteger(measurement.present) && measurement.present >= 0 && measurement.present < 2 ** keys.length;
  return Object.fromEntries(keys.map((key, index) => [key, verified ? Boolean(measurement.present & 2 ** index) : null]));
}
