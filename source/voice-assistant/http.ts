// Every API Jarvis talks to goes through here, so a dead connection ends in a
// clear message instead of "thinking" forever.

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_WAIT_MS = 5_000;

export interface ResilientFetchOptions {
  /** Covers the whole request, body included. Null when the caller times the body itself (streams). */
  readonly timeoutMs: number | null;
  /**
   * Methods tried once more after a network error, 429 or 5xx. Leave out POST
   * wherever repeating a request could do something twice, such as creating an event.
   */
  readonly retryMethods?: readonly string[];
  readonly retryDelayMs?: number;
}

export function resilientFetch(base: typeof fetch, options: ResilientFetchOptions): typeof fetch {
  const retryMethods = options.retryMethods ?? ["GET"];
  return async (input, init = {}) => {
    const signals = [
      ...(init.signal ? [init.signal] : []),
      ...(options.timeoutMs === null ? [] : [AbortSignal.timeout(options.timeoutMs)]),
    ];
    const signal = signals.length > 0 ? AbortSignal.any(signals) : null;
    const attempt = () => base(input, signal ? { ...init, signal } : init);
    if (!retryMethods.includes((init.method ?? "GET").toUpperCase())) return attempt();
    let wait = options.retryDelayMs ?? 500;
    try {
      const response = await attempt();
      if (!RETRY_STATUS.has(response.status)) return response;
      const retryAfter = Number(response.headers.get("retry-after"));
      if (retryAfter > 0) wait = Math.min(retryAfter * 1000, MAX_RETRY_WAIT_MS);
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      // An interrupt or a timeout is final; only a failed connection is worth another try.
      if (signal?.aborted) throw error;
    }
    await pause(wait, signal);
    return attempt();
  };
}

function pause(ms: number, signal: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

/** What the user reads when something fails: network trouble in plain words, anything else as is. */
export function describeError(error: unknown, language: string): string {
  const portuguese = language.toLowerCase().startsWith("pt");
  const { name, message } = error instanceof Error ? error : { name: "", message: String(error) };
  if (name === "TimeoutError") return portuguese ? "O serviço demorou demasiado a responder. Tenta outra vez." : "The service took too long to answer. Try again.";
  if (error instanceof TypeError && /fetch failed|terminated|network/i.test(message)) return portuguese ? "Não consegui ligar à internet. Verifica a rede e tenta outra vez." : "I couldn't reach the internet. Check your connection and try again.";
  return message;
}
