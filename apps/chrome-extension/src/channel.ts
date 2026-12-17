const OPEN_TIMEOUT_MS = 5_000;
// RFC 6455 caps control frame payloads at 125 bytes (2-byte code + 123-byte reason).
const MAX_CLOSE_REASON_BYTES = 123;
const UTF8_ENCODER = new TextEncoder();

function truncateCloseReason(reason: string): string {
  if (UTF8_ENCODER.encode(reason).byteLength <= MAX_CLOSE_REASON_BYTES) {
    return reason;
  }
  let bytes = 0;
  let result = "";
  for (const character of reason) {
    const charBytes = UTF8_ENCODER.encode(character).byteLength;
    if (bytes + charBytes > MAX_CLOSE_REASON_BYTES) {
      break;
    }
    bytes += charBytes;
    result += character;
  }
  return result;
}

interface RelayCommandMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: unknown[];
}

export interface RelayChannel {
  readonly closed: boolean;
  onCommand?: (method: string, params: unknown[]) => Promise<unknown>;
  onClose?: () => void;
  sendEvent(method: string, params: unknown[]): void;
  close(reason?: string): void;
}

/**
 * JSON-RPC WebSocket transport between the extension service worker and one
 * Playwright MCP CDPRelayServer instance on 127.0.0.1.
 */
export class WebSocketChannel implements RelayChannel {
  readonly #ws: WebSocket;
  #closed = false;
  onCommand?: (method: string, params: unknown[]) => Promise<unknown>;
  onClose?: () => void;

  static async open(url: string): Promise<WebSocketChannel> {
    const ws = new WebSocket(url);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("WebSocket error"));
        timer = setTimeout(
          () => reject(new Error("Connection timeout")),
          OPEN_TIMEOUT_MS,
        );
      });
    } catch (error) {
      ws.close();
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to connect to MCP relay: ${message}`, {
        cause: error,
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return new WebSocketChannel(ws);
  }

  constructor(ws: WebSocket) {
    this.#ws = ws;
    this.#ws.onmessage = (event) => {
      void this.#onMessage(String(event.data));
    };
    this.#ws.onclose = () => this.#didClose();
  }

  get closed(): boolean {
    return this.#closed;
  }

  sendEvent(method: string, params: unknown[]): void {
    this.#send({ method, params });
  }

  close(reason?: string): void {
    try {
      if (
        this.#ws.readyState === WebSocket.OPEN ||
        this.#ws.readyState === WebSocket.CONNECTING
      ) {
        const safeReason =
          reason === undefined ? undefined : truncateCloseReason(reason);
        try {
          this.#ws.close(1000, safeReason);
        } catch {
          try {
            this.#ws.close(1000);
          } catch {
            // Best-effort close; always finalize local channel state below.
          }
        }
      }
    } finally {
      this.#didClose();
    }
  }

  async #onMessage(data: string): Promise<void> {
    let message: RelayCommandMessage;
    try {
      message = JSON.parse(data) as RelayCommandMessage;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.close(`Error parsing message: ${detail}`);
      return;
    }
    if (typeof message.method !== "string") {
      this.close("Malformed relay message: missing method");
      return;
    }
    try {
      const handler = this.onCommand;
      if (!handler) {
        throw new Error("Session command handler is not attached");
      }
      const result = await handler(message.method, message.params ?? []);
      if (message.id !== undefined) {
        this.#send({ id: message.id, result: result ?? {} });
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (message.id !== undefined) {
        this.#send({ id: message.id, error: detail });
      }
    }
  }

  #send(payload: Record<string, unknown>): void {
    if (this.#ws.readyState === WebSocket.OPEN) {
      this.#ws.send(JSON.stringify(payload));
    }
  }

  #didClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.onClose?.();
  }
}
