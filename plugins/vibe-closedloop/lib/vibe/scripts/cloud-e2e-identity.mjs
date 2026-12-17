/** The pinned provider's identity declaration is the sole source of host values a managed E2E lane can receive. */
export function e2eIdentityKeys(recipe) {
  const keys = [recipe?.identityKey, recipe?.sandboxOrgIdentityKey,
    ...(Array.isArray(recipe?.containerIdentity) ? recipe.containerIdentity.map(entry =>
      typeof entry === "string" ? entry : entry?.name) : [])];
  return [...new Set(keys.filter(key => typeof key === "string" && /^[A-Z_][A-Z0-9_]*$/.test(key)))];
}

/** Read only named, present values. An explicitly empty value differs from an unset one. */
export function e2eIdentityEnvironment(keys, host = process.env) {
  return Object.fromEntries(keys.filter(key => typeof key === "string" && /^[A-Z_][A-Z0-9_]*$/.test(key) &&
    Object.hasOwn(host, key) && typeof host[key] === "string")
    .map(key => [key, host[key]]));
}
