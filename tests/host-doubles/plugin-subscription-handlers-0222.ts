// 派单 143-A AG01：Paseo 0.22.2 真实宿主插件子进程侧 `PluginSubscriptionHandlers`
// 的忠实测试替身。逐方法对照 app.asar 内
// node_modules/@getpaseo/server/dist/server/server/plugins/subscription-handlers.js:7-160：
// - start(): 同步调用 handler；同步抛错 → active.delete + abort + channel.send({type:"error"})；
// - 返回 function → adoptOrInvokeCleanup（宿主保留 cleanup，release 时调用）；
// - 返回 Promise-like 且解析为 function → 采纳 cleanup；解析为其他值 → close(subscriptionId)；
// - close() → release()（abort 信号 + invokeCleanup）后发 `subscription.closed`；
// - push() 校验事件 schema 与 wire 值，等待 result/ack 之后才发送 `subscription.event`。
// 该替身只替换进程间 channel/paseo，不改变生命周期判定，避免「直接 await handler 返回值」的失真。
import { assertPluginWireValue } from "@getpaseo/protocol/binary-frames/index";

export type SubscriptionChannelMessage = Record<string, any>;

export interface SubscriptionChannel {
  send(message: SubscriptionChannelMessage): void;
  sendAndWait(message: SubscriptionChannelMessage): Promise<void> | void;
}

interface RegisteredSubscription {
  contract: any;
  handler: (input: any, context: any) => any;
}

interface ActiveSubscription {
  controller: AbortController;
  cleanup?: () => any;
}

export class PluginSubscriptionHandlers0222 {
  registered = new Map<string, RegisteredSubscription>();
  active = new Map<string, ActiveSubscription>();
  pendingSetups = new Set<Promise<void>>();
  pendingCleanups = new Set<Promise<void>>();
  channel: SubscriptionChannel;

  constructor(channel: SubscriptionChannel) {
    this.channel = channel;
  }

  has(name: string): boolean {
    return this.registered.has(name);
  }

  register(contract: any, handler: (input: any, context: any) => any): void {
    this.registered.set(contract.name, { contract, handler });
  }

  catalog(): string[] {
    return [...this.registered.keys()].sort();
  }

  start(message: { requestId: string; subscriptionId: string; method: string; input?: unknown }, paseo: unknown): void {
    const { requestId, subscriptionId } = message;
    const registered = this.registered.get(message.method);
    if (!registered) {
      this.channel.send({ type: "error", requestId, error: `Unknown subscription: ${message.method}` });
      return;
    }
    const parsed = registered.contract.input.safeParse(message.input);
    if (!parsed.success) {
      this.channel.send({ type: "error", requestId, error: `Invalid input for ${message.method}: ${parsed.error.message}` });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let acknowledge = () => {};
    const acknowledged = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    const push = async (event: any) => {
      if (signal.aborted) return;
      registered.contract.event.parse(event);
      assertPluginWireValue(event, "event");
      await acknowledged;
      if (signal.aborted) return;
      await this.channel.sendAndWait({ type: "subscription.event", subscriptionId, event });
    };
    const active: ActiveSubscription = { controller };
    this.active.set(subscriptionId, active);
    let result: any;
    try {
      result = registered.handler(parsed.data, { paseo, push, signal });
    } catch (error) {
      this.active.delete(subscriptionId);
      controller.abort();
      this.channel.send({ type: "error", requestId, error: describeError(error) });
      return;
    }
    if (typeof result === "function") {
      this.adoptOrInvokeCleanup(subscriptionId, active, signal, result);
    }
    this.channel.send({ type: "result", requestId, output: null });
    acknowledge();
    if (typeof result !== "function" && isPromiseLike(result)) {
      const pendingSetup = Promise.resolve(result)
        .then((resolved: any) => {
          if (typeof resolved === "function") {
            this.adoptOrInvokeCleanup(subscriptionId, active, signal, resolved);
          } else {
            this.close(subscriptionId);
          }
          return undefined;
        }, (error: unknown) => this.close(subscriptionId, describeError(error)))
        .finally(() => {
          this.pendingSetups.delete(pendingSetup);
        });
      this.pendingSetups.add(pendingSetup);
    }
  }

  /** The daemon released the subscription; it needs no closed message back. */
  release(subscriptionId: string): void {
    const active = this.active.get(subscriptionId);
    if (!active) return;
    this.active.delete(subscriptionId);
    const cleanup = active.cleanup;
    active.cleanup = undefined;
    active.controller.abort();
    if (cleanup) this.invokeCleanup(cleanup);
  }

  async releaseAll(): Promise<void> {
    for (const subscriptionId of this.active.keys()) this.release(subscriptionId);
    while (this.pendingSetups.size > 0 || this.pendingCleanups.size > 0) {
      await Promise.all(this.pendingSetups);
      await Promise.all(this.pendingCleanups);
    }
  }

  adoptOrInvokeCleanup(subscriptionId: string, active: ActiveSubscription, signal: AbortSignal, cleanup: () => any): void {
    if (signal.aborted || this.active.get(subscriptionId) !== active) {
      this.invokeCleanup(cleanup);
      return;
    }
    active.cleanup = cleanup;
  }

  invokeCleanup(cleanup: () => any): void {
    try {
      const result = cleanup();
      if (isPromiseLike(result)) {
        const pending = Promise.resolve(result)
          .then(() => undefined, (error: unknown) => {
            console.error("Plugin subscription cleanup failed", error);
          })
          .finally(() => {
            this.pendingCleanups.delete(pending);
          });
        this.pendingCleanups.add(pending);
      }
    } catch (error) {
      console.error("Plugin subscription cleanup failed", error);
    }
  }

  close(subscriptionId: string, error?: string): void {
    if (!this.active.has(subscriptionId)) return;
    this.release(subscriptionId);
    this.channel.send({
      type: "subscription.closed",
      subscriptionId,
      ...(error === undefined ? {} : { error }),
    });
  }
}

function isPromiseLike(value: any): value is PromiseLike<unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof value.then === "function";
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
