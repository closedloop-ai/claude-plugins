declare module "*/secret-redaction.mjs" {
  /** Mask credentials and credential-shaped values in log text. */
  export function redactSecrets(text: string): string;
}
