// 派单 152-A 前置（A4 场景5 去抖动）：仅供子进程测试经 NODE_OPTIONS=--import 预加载的可控时钟。
// 未设置 AGY_TEST_CLOCK_FILE 时绝不生效（生产/其他测试仍用系统 Date.now）。设置后 Date.now 返回
// 测试显式写入共享时钟文件的虚拟毫秒值；文件短暂为空/半写时沿用上一次有效读数，避免读到 0。
import { readFileSync } from "node:fs";

const clockFile = process.env.AGY_TEST_CLOCK_FILE;
if (clockFile) {
  const systemNow = Date.now.bind(Date);
  let last = systemNow();
  const virtualNow = () => {
    try {
      const raw = readFileSync(clockFile, "utf8").trim();
      if (raw !== "") {
        const next = Number(raw);
        if (Number.isFinite(next)) last = next;
      }
    } catch {
      // 测试清理/尚未落盘时沿用上次有效虚拟时间，不抛错干扰桥接生命周期。
    }
    return last;
  };
  Object.defineProperty(Date, "now", { value: virtualNow, configurable: true, writable: true });
}
