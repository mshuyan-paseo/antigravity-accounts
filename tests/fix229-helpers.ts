/** 单元测试共享工具：临时目录与可控时钟/定时器（都只写 impl-229-3/tests/.tmp 内）。 */
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SwitchGuardFile, SwitchGuardState } from "../server/switch-guard.ts";

const TMP_ROOT = join(dirname(fileURLToPath(import.meta.url)), ".tmp");

export async function makeTempDir(t: { after(fn: () => unknown): void }, prefix: string): Promise<string> {
  await mkdir(TMP_ROOT, { recursive: true });
  const dir = await mkdtemp(join(TMP_ROOT, prefix));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  return dir;
}

export async function readGuardFile(path: string): Promise<SwitchGuardFile> {
  return JSON.parse(await readFile(path, "utf8")) as SwitchGuardFile;
}

export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export interface FakeTimer {
  id: number;
  at: number;
  ms: number;
  cleared: boolean;
  callback: () => void;
}

/** 可控时钟 + 单次定时器队列；测试显式 fireNext() 并 await writer.flush() 等待异步泵静止。 */
export function createFakeScheduler(start: number) {
  let now = start;
  let nextId = 1;
  const timers: FakeTimer[] = [];
  return {
    now: () => now,
    setTimer: (callback: () => void, ms: number): number => {
      const timer: FakeTimer = { id: nextId++, at: now + Math.max(0, ms), ms, cleared: false, callback };
      timers.push(timer);
      return timer.id;
    },
    clearTimer: (handle: unknown): void => {
      const found = timers.find((timer) => timer.id === handle);
      if (found) found.cleared = true;
    },
    pending: (): FakeTimer[] => timers.filter((timer) => !timer.cleared).sort((a, b) => a.at - b.at || a.id - b.id),
    pendingDelays: (): number[] => timers.filter((timer) => !timer.cleared).sort((a, b) => a.at - b.at || a.id - b.id).map((timer) => timer.at - now),
    advance: (ms: number): void => { now += ms; },
    setNow: (value: number): void => { now = value; },
    fire: (timer: FakeTimer): void => {
      if (timer.cleared) throw new Error("timer already cleared: " + timer.id);
      timer.cleared = true;
      now = Math.max(now, timer.at);
      timer.callback();
    },
    /** 触发最早到期的未清除定时器；调用方随后 await writer.flush()。 */
    fireNext: (): FakeTimer | null => {
      const next = timers.filter((timer) => !timer.cleared).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) return null;
      next.cleared = true;
      now = Math.max(now, next.at);
      next.callback();
      return next;
    },
  };
}

export function guardState(patch: Partial<SwitchGuardState> = {}): SwitchGuardState {
  return {
    active: false,
    phase: "idle",
    gateBlocked: false,
    allowedAgentIds: [],
    pendingResumeAgentIds: [],
    txId: null,
    quotaWaiting: false,
    ...patch,
  };
}

/** 从临时文件名读取写到 rename 阶段的文档标签（用于断言“哪些状态真正尝试落盘”）。 */
export function labelOfFile(file: SwitchGuardFile): string {
  if (!file.active) return file.phase === "idle" ? "idle" : `${file.phase}:inactive`;
  return `${file.phase}:${JSON.stringify(file.allowedAgentIds)}`;
}
