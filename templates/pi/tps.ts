import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// 把任务级 decode tok/s 发布给 pi-footer 的 "event" widget（widgetId 固定为 tps）。
// 口径对齐 DSH：Σ provider 上报的 usage.output ÷ Σ 解码耗时（首个非空增量到消息结束），
// 任务内累计并在每次有效响应结束后发布，TTFT、工具耗时与流式估算不计入。
const FOOTER_WIDGET_EVENT = "pi-footer:update-widget";
const WIDGET_ID = "tps";
// 工具调用参数可能被缓冲后一次到达，decode 窗口塌缩到毫秒级；按每 token 至少 1ms 兜底。
const MIN_DECODE_MS_PER_TOKEN = 1;
const COMPLETED_STOP_REASONS = new Set(["stop", "length", "toolUse"]);

interface Response {
  firstTokenAt: number | null;
}

interface Totals {
  outputTokens: number;
  decodeMs: number;
  responses: number;
}

function emptyTotals(): Totals {
  return { outputTokens: 0, decodeMs: 0, responses: 0 };
}

export default function tps(pi: ExtensionAPI): void {
  let taskActive = false;
  let response: Response | null = null;
  let totals = emptyTotals();
  let published: string | null = null;

  function publish(value: string | null): void {
    if (value === published) return;
    published = value;
    pi.events.emit(FOOTER_WIDGET_EVENT, { widgetId: WIDGET_ID, value });
  }

  function resetTask(): void {
    response = null;
    totals = emptyTotals();
  }

  pi.on("before_agent_start", async () => {
    taskActive = true;
    resetTask();
  });

  pi.on("message_start", async (event) => {
    if (!taskActive || event.message.role !== "assistant") return;
    response = { firstTokenAt: null };
  });

  pi.on("message_update", async (event) => {
    if (!taskActive || event.message.role !== "assistant") return;
    response ??= { firstTokenAt: null };
    if (response.firstTokenAt !== null) return;
    if (!isNonEmptyDelta(event.assistantMessageEvent)) return;
    response.firstTokenAt = Date.now();
  });

  pi.on("message_end", async (event) => {
    if (!taskActive || event.message.role !== "assistant") return;
    const finished = response;
    response = null;
    if (!finished || finished.firstTokenAt === null) return;

    const message = event.message;
    if (!COMPLETED_STOP_REASONS.has(message.stopReason)) return;
    const outputTokens = readUsageOutput(message);
    if (outputTokens === null) return;

    const decodeMs = Math.max(
      Date.now() - finished.firstTokenAt,
      outputTokens * MIN_DECODE_MS_PER_TOKEN,
    );
    if (!Number.isFinite(decodeMs) || decodeMs <= 0) return;

    totals.outputTokens += outputTokens;
    totals.decodeMs += decodeMs;
    totals.responses += 1;
    if (totals.outputTokens <= 0) return;
    const value = totals.outputTokens / (totals.decodeMs / 1000);
    if (Number.isFinite(value)) publish(`${formatTps(value)} tok/s`);
  });

  pi.on("agent_settled", async () => {
    taskActive = false;
    response = null;
  });

  pi.on("session_start", async () => {
    taskActive = false;
    resetTask();
    publish(null);
  });
}

// DSH 显示规则：10 以上取整，10 以下保留一位小数。
function formatTps(tps: number): string {
  const value = Math.max(0, tps);
  return value >= 10 ? String(Math.round(value)) : String(Math.round(value * 10) / 10);
}

function isNonEmptyDelta(event: { type: string; delta?: unknown }): boolean {
  const streamed =
    event.type === "text_delta" ||
    event.type === "thinking_delta" ||
    event.type === "toolcall_delta";
  return streamed && typeof event.delta === "string" && event.delta.length > 0;
}

function readUsageOutput(message: { usage?: { output?: unknown } }): number | null {
  const output = message.usage?.output;
  return typeof output === "number" && Number.isFinite(output) && output >= 0 ? output : null;
}
