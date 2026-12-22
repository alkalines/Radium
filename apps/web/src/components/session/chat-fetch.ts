const browserNetworkError =
  /^(?:network ?error(?: when attempting to fetch resource)?|failed to fetch|fetch failed|load failed|error in input stream)\.?$/i;

/** Add transient diagnostics only at the browser HTTP boundary, before chat events are parsed. */
export async function fetchChat(
  input: RequestInfo | URL,
  init?: RequestInit,
  request: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = globalThis.fetch,
): Promise<Response> {
  const started = performance.now();
  const operation =
    init?.method === "GET" ? "Resume (GET /api/chat/:id/stream)" : "Send (POST /api/chat)";

  function diagnose(error: unknown, status?: number) {
    if (
      init?.signal?.aborted ||
      !(error instanceof Error) ||
      error.name === "AbortError" ||
      !browserNetworkError.test(error.message)
    ) {
      return error;
    }

    const stage =
      status === undefined
        ? "No HTTP response received."
        : `Connection lost while reading the reply (HTTP ${status}).`;
    const elapsed = Math.round(performance.now() - started);
    const hint =
      globalThis.navigator?.onLine === false
        ? "The browser reports it is offline."
        : "Check the browser Network panel and Radium server or proxy logs.";
    // Keep TypeError and “network” so the chat SDK recognizes a resumable disconnect.
    const reason = error.message.replace(/\.$/, "");
    return new TypeError(
      `${operation}: ${stage} Network details: ${reason}. ${new Date().toISOString()} after ${elapsed} ms. ${hint}`,
      { cause: error },
    );
  }

  let response: Response;
  try {
    response = await request(input, init);
  } catch (error) {
    throw diagnose(error);
  }
  if (!response.ok || !response.body) return response;

  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      } catch (error) {
        controller.error(diagnose(error, response.status));
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, response);
}

// Preserve the extra fetch method in the server runtime's transport contract.
fetchChat.preconnect = globalThis.fetch.preconnect;
