import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk/protocol";
import { setTimeout as delay } from "node:timers/promises";

export function isInvocationConflict(error: unknown): boolean {
  return error instanceof JsonRpcCallError && error.code === PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED &&
    error.message === "Missing or unknown invocation scope";
}

// An instance job can overlap a scoped agent invocation. Retry only its
// initial read in the very same context, before any work has been claimed.
export async function readJobInput<T>(read: () => Promise<T>): Promise<T> {
  for (const wait of [400, 1600]) {
    try { return await read(); }
    catch (error) {
      if (!isInvocationConflict(error)) throw error;
      await delay(wait);
    }
  }
  return read();
}
