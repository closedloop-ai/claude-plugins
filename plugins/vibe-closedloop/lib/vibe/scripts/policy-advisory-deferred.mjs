// For modules on light import paths (the unit review, the rulings lookup): the advisory writer and the cloud redaction
// it uses load only when an advisory is actually raised, so importing the caller loads no cloud module.
import { createRequire } from "node:module";

const requireModule = createRequire(import.meta.url);

/** Raise a policy advisory, loading its writer on first use: synchronously where Node can require an ES module. */
export function deferredPolicyAdvisory(advisory) {
  let writer;
  try { ({ policyAdvisory: writer } = requireModule("./policy-advisory.mjs")); }
  catch {
    return import("./policy-advisory.mjs").then(({ policyAdvisory }) => policyAdvisory(advisory))
      .catch((error) => { process.stderr.write(`Warning [${advisory.code}]: advisory not saved (${error?.code ?? "load failed"})\n`); });
  }
  return writer(advisory);
}
