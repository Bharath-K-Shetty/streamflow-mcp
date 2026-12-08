/**
 * Retries RPC requests that fail at the network level ("fetch failed"):
 * dropped connections and resets that public RPCs produce under load.
 * HTTP error responses are returned as-is and never retried here.
 *
 * Resending a transaction is safe: Solana deduplicates an already-signed
 * transaction by its signature.
 */
export function installFetchRetry(attempts = 4, baseDelayMs = 400): void {
  const original = globalThis.fetch;
  if ((original as { __retrying?: boolean }).__retrying) return;

  const wrapped = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        return await original(input, init);
      } catch (err) {
        if (!(err instanceof TypeError) || init?.signal?.aborted) throw err;
        lastError = err;
        await new Promise((r) => setTimeout(r, baseDelayMs * 3 ** attempt));
      }
    }
    throw lastError;
  };
  (wrapped as { __retrying?: boolean }).__retrying = true;
  globalThis.fetch = wrapped as typeof fetch;
}

// Installed on import: this module must be the first import of the entry point,
// because @solana/web3.js captures globalThis.fetch when it loads.
installFetchRetry();
