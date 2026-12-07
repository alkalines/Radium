/** Receives one published message. Listeners must not throw; a throw is logged and skipped. */
export type BusListener = (message: string) => void;

/**
 * Wire tagging for bus payloads. One subscriber transport (the edge adapter's REST subscribe
 * stream) carries messages as single SSE lines, so a payload may not contain a newline — but
 * `resumable-stream` publishes raw chat chunks, which can. `createBus` therefore publishes a
 * tagged base64url payload and unwraps it before delivery, in every runtime adapter alike, so
 * the wire format does not depend on which adapter published. Payloads that bypass `createBus`
 * (the live log's Lua append script publishes wake entry IDs directly) carry no tag and pass
 * through raw.
 */
const BUS_ENCODING_PREFIX = "radium-bus-v1:";

function encodeBusMessage(message: string): string {
  const bytes = new TextEncoder().encode(message);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  const base64 = btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${BUS_ENCODING_PREFIX}${base64}`;
}

function decodeBusMessage(payload: string): string {
  if (!payload.startsWith(BUS_ENCODING_PREFIX)) return payload;
  const unpadded = payload
    .slice(BUS_ENCODING_PREFIX.length)
    .replaceAll("-", "+")
    .replaceAll("_", "/");
  const base64 = unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, "=");
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/**
 * Process-wide publish/subscribe over Valkey channels, used to wake local subscribers (live log,
 * job runner, socket lifecycle). Delivery is at-most-once and only to processes connected at
 * publish time: durable data travels through Postgres or the live log, never through the bus.
 */
export interface Bus {
  publish(channel: string, message: string): Promise<void>;
  /**
   * Resolves once Valkey confirmed the subscription, so a publish issued afterwards is delivered.
   * Returns the function that removes this listener.
   */
  subscribe(channel: string, listener: BusListener): Promise<() => Promise<void>>;
}

/**
 * The runtime adapter: one publishing connection plus one dedicated subscriber connection.
 * `subscribe` is called once per channel while it has local listeners, `unsubscribe` when the last
 * one leaves.
 */
export interface PubSubConnection {
  publish(channel: string, message: string): Promise<unknown>;
  subscribe(channel: string, deliver: BusListener): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
}

interface ChannelEntry {
  listeners: Set<BusListener>;
  subscribed: Promise<unknown>;
}

/** Multiplexes any number of local listeners onto one Valkey subscription per channel. */
export function createBus(connection: PubSubConnection): Bus {
  const channels = new Map<string, ChannelEntry>();

  function release(channel: string, entry: ChannelEntry, listener: BusListener) {
    entry.listeners.delete(listener);
    if (entry.listeners.size > 0 || channels.get(channel) !== entry) return;

    channels.delete(channel);
    // A re-subscribe issued meanwhile is ordered after this UNSUBSCRIBE on the same connection.
    return connection.unsubscribe(channel);
  }

  return {
    async publish(channel, message) {
      await connection.publish(channel, encodeBusMessage(message));
    },

    async subscribe(channel, listener) {
      let entry = channels.get(channel);
      if (!entry) {
        const listeners = new Set<BusListener>();
        const deliver = (message: string) => {
          const decoded = decodeBusMessage(message);
          for (const each of listeners) {
            try {
              each(decoded);
            } catch (error) {
              console.error(`[bus] listener for ${channel} threw`, error);
            }
          }
        };
        entry = { listeners, subscribed: connection.subscribe(channel, deliver) };
        channels.set(channel, entry);
      }

      const current = entry;
      current.listeners.add(listener);
      try {
        await current.subscribed;
      } catch (error) {
        await release(channel, current, listener);
        throw error;
      }

      let active = true;
      return async () => {
        if (!active) return;
        active = false;
        await release(channel, current, listener);
      };
    },
  };
}
