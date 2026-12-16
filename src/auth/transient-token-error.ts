const TRANSIENT_ERROR_CODES = new Set([
  "temporarily_unavailable",
  "server_error",
  "network_error",
  "post_request_failed",
]);

const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
]);

export function isTransientTokenError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("errorCode" in error && error.errorCode !== "") {
    return typeof error.errorCode === "string" && TRANSIENT_ERROR_CODES.has(error.errorCode);
  }
  return "code" in error && typeof error.code === "string" && TRANSIENT_CODES.has(error.code);
}
