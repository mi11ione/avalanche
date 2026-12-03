import type { ServerToWorker, WorkerToServer } from "../../shared/protocol";

export type LinkState = "connecting" | "open" | "down";

export interface LinkHandlers {
  hello(): Promise<WorkerToServer>;
  message(message: ServerToWorker): void;
  state(state: LinkState): void;
}

const backoffMs = [200, 400, 800, 1200, 1800, 2500];
const silenceLimitMs = 13000;
const openLimitMs = 7000;
const staleAfterMs = 7000;
const replacedReason = "replaced by a new connection";

export class PoolLink {
  private socket: WebSocket | null = null;
  private attempt = 0;
  private openedAt = 0;
  private heardAt = 0;
  private greeted = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private yielded = false;
  private outbox: WorkerToServer[] = [];

  constructor(
    private readonly url: string,
    private readonly handlers: LinkHandlers,
  ) {}

  start(): void {
    this.open();
    setInterval(() => this.watch(), 1000);
    addEventListener("online", () => this.nudge());
    addEventListener("pageshow", () => this.nudge());
    addEventListener("pagehide", (event) => {
      if ((event as PageTransitionEvent).persisted) this.drop();
    });
  }

  get ready(): boolean {
    return this.greeted && this.socket?.readyState === WebSocket.OPEN;
  }

  send(message: WorkerToServer): boolean {
    if (!this.ready) return false;
    try {
      this.socket!.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  deliver(message: WorkerToServer): void {
    if (!this.send(message)) this.outbox.push(message);
  }

  nudge(): void {
    this.yielded = false;
    const socket = this.socket;
    if (socket && socket.readyState === WebSocket.CONNECTING) return;
    if (socket && socket.readyState === WebSocket.OPEN && Date.now() - this.heardAt < staleAfterMs) return;
    this.attempt = 0;
    this.scheduleOpen(0);
  }

  restart(): void {
    this.drop();
    this.attempt = 0;
    this.scheduleOpen(0);
  }

  private drop(): void {
    const socket = this.socket;
    this.socket = null;
    this.greeted = false;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      try {
        socket.close(1000, "bye");
      } catch {
        return;
      }
    }
  }

  private scheduleOpen(delay: number): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, delay);
  }

  private open(): void {
    this.drop();
    this.yielded = false;
    this.handlers.state("connecting");
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch {
      this.lost();
      return;
    }
    this.socket = socket;
    this.openedAt = Date.now();
    this.heardAt = Date.now();

    socket.onopen = () => {
      this.heardAt = Date.now();
      this.handlers
        .hello()
        .then((hello) => {
          if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
          socket.send(JSON.stringify(hello));
        })
        .catch(() => this.lost());
    };

    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.heardAt = Date.now();
      let message: ServerToWorker;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.t === "ping") {
        socket.send(JSON.stringify({ t: "pong" } satisfies WorkerToServer));
        return;
      }
      if (message.t === "welcome") {
        this.greeted = true;
        this.attempt = 0;
        this.handlers.state("open");
        this.handlers.message(message);
        this.flush();
        return;
      }
      this.handlers.message(message);
    };

    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      if (event.code === 1000 && event.reason === replacedReason && document.visibilityState !== "visible") this.yieldToVisibleTab();
      else this.lost();
    };

    socket.onerror = () => {
      if (this.socket === socket) this.lost();
    };
  }

  private flush(): void {
    const pending = this.outbox;
    this.outbox = [];
    for (const message of pending) this.deliver(message);
  }

  private yieldToVisibleTab(): void {
    this.drop();
    this.yielded = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.handlers.state("down");
  }

  private lost(): void {
    this.drop();
    this.handlers.state("down");
    const base = backoffMs[Math.min(this.attempt, backoffMs.length - 1)]!;
    this.attempt += 1;
    this.scheduleOpen(base + Math.random() * 250);
  }

  private watch(): void {
    const socket = this.socket;
    if (!socket) {
      if (!this.retryTimer && !this.yielded) this.scheduleOpen(0);
      return;
    }
    const now = Date.now();
    if (socket.readyState === WebSocket.CONNECTING && now - this.openedAt > openLimitMs) this.lost();
    else if (socket.readyState === WebSocket.OPEN && now - this.heardAt > silenceLimitMs) this.lost();
    else if (socket.readyState >= WebSocket.CLOSING) this.lost();
  }
}
