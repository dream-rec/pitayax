import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * 部分网关（如 zuoyebang 的 deepseek-v4.1-flash）把 base64 截图计入 input_tokens，
 * 一次带图请求的 totalTokens 会虚高到超过模型窗口。pi-ai 用上一条 assistant 的
 * usage 估算上下文，据此把 max_output_tokens 压到最小值 16，之后每条回复都截断在
 * 16 token 并被丢弃，用量一直停留在那条虚高记录上形成死循环。
 * 发请求前在上下文副本里清零超出窗口的 usage，让 pi-ai 退回按消息内容估算；
 * 会话里记录的原始 usage、上下文进度条和 Magic Context 的压缩判断都不受影响。
 */
const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
};

interface UsageLike {
  totalTokens?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

function contextTokens(usage: UsageLike): number {
  if (typeof usage.totalTokens === "number" && usage.totalTokens > 0) {
    return usage.totalTokens;
  }
  return (
    (usage.input ?? 0) +
    (usage.output ?? 0) +
    (usage.cacheRead ?? 0) +
    (usage.cacheWrite ?? 0)
  );
}

export default function usageGuard(pi: ExtensionAPI): void {
  pi.on("context_with_system", (event, ctx) => {
    const window = ctx.model?.contextWindow ?? 0;
    if (window <= 0) return;

    let changed = false;
    const messages = event.messages.map((message) => {
      if (message.role !== "assistant" || !message.usage) return message;
      if (contextTokens(message.usage) <= window) return message;
      changed = true;
      return { ...message, usage: ZERO_USAGE };
    });

    return changed ? { messages } : undefined;
  });
}
