/**
 * `text` with each URL's userinfo (a credential) replaced by `<redacted>`, through the authority's last `@`, and the
 * same for a schemeless `user:password@host` such as a proxy set without a scheme. A password may hold `#`, `?`, `@`
 * or a slash, so a path with an `@` after a port may go too.
 */
export function redactUserinfo(text) {
  return String(text).replace(/\S+/g, (word) => throughLastAt(word, /(:\/\/)(?:[^/:@]+:.*|[^/]+)@/gis))
    .replace(/[^\s"']+/g, (part) => throughLastAt(part, /(^|[=(<,;])[^/@=(<,;:]+:(?!\/\/).*@/s, /[/?#@]/));
}

/** `word` with what `pattern` finds up to its last `@` (one not followed by a `not` character) redacted, in time linear in the word. */
function throughLastAt(word, pattern, not = /[]/) {
  let end = word.length + 1;
  do end = word.lastIndexOf("@", end - 2) + 1; while (end > 1 && not.test(word[end] ?? ""));
  return word.slice(0, end).replace(pattern, "$1<redacted>@") + word.slice(end);
}

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|(?:API|PRIVATE|ACCESS)[_-]?KEY|CREDENTIAL|AUTH/i;
const SECRET_VALUE = new RegExp(String.raw`(?<![\w-])((?=[\w-]*(?:${SECRET_NAME.source}))[\w-]+\\*["']?)(\s*[=:]\s*)(\\+"[^"]*"|"[^"]*"|'[^']*'|\S+)`, "gi");

/** Redact bare credential values from declared env without masking ordinary CI flags or test output. */
export function ciSecretRedactor(...scopes) {
  const secrets = new Set();
  for (const [name, value] of scopes.flatMap(scope => Object.entries(scope))) {
    const text = String(value);
    if (text && SECRET_NAME.test(name)) {
      for (const part of text.split(/[\r\n]+/).filter(Boolean)) secrets.add(part);
    }
    try {
      const { password } = new URL(text);
      if (password) {
        secrets.add(password);
        secrets.add(decodeURIComponent(password));
      }
    } catch { /* Ordinary literals and malformed URLs still use the common output redactor. */ }
  }
  const pattern = literalSecretPattern(secrets);
  return value => {
    const text = redactSecrets(value);
    return pattern ? text.replace(pattern, "<redacted>") : text;
  };
}


function literalSecretPattern(secrets) {
  return secrets.size ? new RegExp([...secrets].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : null;
}

/** Redact declared identity values even when they have no secret-like variable name or log prefix. */
export function declaredIdentityRedactor(environment) {
  const values = new Set(Object.values(environment).flatMap(value => value.split(/[\r\n]+/)).filter(Boolean));
  const exact = literalSecretPattern(values);
  return value => redactSecrets(exact ? String(value ?? "").replace(exact, "<redacted>") : value);
}


/** What a delimiter after the value's first `@` starts, if it can be another secret's name; else nothing. */
function afterAt(value) {
  const rest = value.slice(value.indexOf("@")).replace(/^[^;,&"'{}]*/, "");
  return /[=:]|bearer|cookie/i.test(rest) ? rest : "";
}

/**
 * `text` with userinfo (redactUserinfo, and a URL's through its word's last `@`), bearer tokens, cookies, known token
 * shapes, secret-named assignments and options replaced by `<redacted>`. A secret-named value that holds an `@` goes
 * first and keeps one, so no part of it is left as a host and a URL around it is still read as one; `afterAt` leaves an
 * unquoted one's rest to the rules below. A URL's own user name is left to the URL rule. Other values wait for the
 * bearer pass, which needs the word before the token.
 */
export function redactSecrets(text) {
  return redactUserinfo(String(text ?? "").replace(SECRET_VALUE, (all, key, sep, value, at, whole) => value.includes("@") && whole.slice(at - 3, at) !== "://" ? `${key}${sep}<redacted>@<redacted>${/^\\*["']/.test(value) ? "" : afterAt(value)}` : all).replace(/\S+/g, (word) => throughLastAt(word, /(:\/\/)[^/:@]+:.*@/is)))
    .replace(/\b((?:set-)?cookie["']?\s*[:=]).*/gi, "$1 <redacted>")
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <redacted>")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{8,}|glpat-[\w-]{8,}|AKIA[A-Z0-9]{16})\b|(?<![\w-])(?=[\w-]*eyJ)[\w-]+\.[\w-]+\.[\w-]*/g, "<redacted>")
    .replace(/(?<![\w-])((?=([\w-]*?--))\2(?=[\w-]*(?:TOKEN|PASSWORD))[\w-]+\s+)("[^"]*"|'[^']*'|\S+)/gi, "$1<redacted>")
    .replace(SECRET_VALUE, "$1$2<redacted>");
}
