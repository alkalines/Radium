const comment = new TextEncoder().encode(": keep-alive\n\n");

/** Keep one HTTP reader alive without adding traffic to the shared replay or saved reply. */
export function keepChatAlive(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let boundary = true;
  let previousLF = false;
  let cancelled = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      // Chat SSE uses LF-delimited events. Never splice a comment into a partial replay frame.
      const timer = boundary
        ? setInterval(() => {
            if ((controller.desiredSize ?? 0) > 0) controller.enqueue(comment);
          }, 5000)
        : undefined;
      try {
        const { done, value } = await reader.read();
        if (cancelled) return;
        if (done) {
          controller.close();
          return;
        }
        if (value.length) {
          const penultimateLF = value.length === 1 ? previousLF : value.at(-2) === 10;
          previousLF = value.at(-1) === 10;
          boundary = penultimateLF && previousLF;
        }
        controller.enqueue(value);
      } finally {
        clearInterval(timer);
      }
    },
    cancel(reason) {
      cancelled = true;
      return reader.cancel(reason);
    },
  });
}
