const networkCodes = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))\b/i;
const networkMessage = /\b(?:timed out|connection (?:reset|closed unexpectedly|refused)|(?:request|operation|network|connection|read|write) timeout|failed to connect to|socket hang up|temporary failure in name resolution|could not resolve host|empty reply from server|early EOF)\b/i;
const serverError = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?: status)?|(?:API|returned) error|status(?: code)?)\s*[:=(]?\s*5\d\d\b/i;

/** Match transient transport failures in structured errors and in diagnostics from a child CLI. */
export function isTransientNetworkError(error) {
  const status = error?.httpStatus ?? error?.status;
  if (Number.isInteger(status) && status >= 400 && status < 600) return status === 408 || status >= 500;
  const detail = [error?.code, error?.cause?.code, error?.message, error?.stderr].join("\n");
  return networkCodes.test(detail) || networkMessage.test(detail) || serverError.test(detail);
}
