import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * pi-footer 的上下文行：后端 | 点阵进度条 当前/窗口 百分比 | 缓存命中率。
 * 点阵用满格盲文，填充段按占用比例走冷色渐变，未用段压暗，流光只在已用段内流动。
 * 百分比按原始模型窗口；缓存命中率按当前会话累计 cacheRead/(input+cacheRead+cacheWrite)。
 */
const STATUS_KEY = "ctx-line";
const BACKEND_KEY = "__piContextBackend";
const BAR_WIDTH = 15;
// 3s 从左到右扫过已用段，拖尾长于前缘，避免只在单个格子上闪。
const SWEEP_MS = 3000;
const SWEEP_TAIL = 4.4;
const SWEEP_LEAD = 1.6;
// 盲文满格 U+28FF：一格 2 列 × 4 行，四行墨迹居中且横向点距是单列字形的一半。
const DOT_GLYPH = "\u28ff";
// 盲文不走终端那套过暗前景色钳制，轨道色可以压得很低。
const DOT_TRACK: Rgb = [52, 60, 90];
const DOT_SWEEP: Rgb = [255, 255, 255];

const ICON = "\ue225";
const CACHE_ICON = "\u{f01bc}";

type Backend = "magic" | "billion";
type Rgb = readonly [number, number, number];

const RESET = "\x1b[0m";
// footer 其他行已占用蓝/青/紫/粉/橙，后端名用没出现过的草绿和淺黄区分。
const MAGIC_COLOR: Rgb = [166, 227, 161];
const BILLION_COLOR: Rgb = [249, 226, 175];
const TEXT: Rgb = [192, 202, 245];
const MUTED: Rgb = [110, 118, 150];
// 窗口分母用独立的紫粉色，避免和第三行 git sha 的暗灰色重色。
const WINDOW_COLOR: Rgb = [200, 150, 170];
const SEP: Rgb = [200, 200, 210];
// cache 用未占用的紫罗兰色，避免和进度条渐变色及第三行重色。
const CACHE_COLOR: Rgb = [198, 160, 246];

// 上下文进度按占用比例走冷色极光渐变，避开黄橙；提升饱和度让点阵更醒目。
const RAMP: ReadonlyArray<readonly [number, Rgb]> = [
  [0, [52, 211, 153]],
  [0.45, [34, 211, 238]],
  [0.8, [96, 165, 250]],
  [1, [129, 140, 248]]
];

interface LineData {
  backend: Backend;
  percent: number;
  tokens: number | undefined;
  window: number;
  cacheHitRate: number | undefined;
}

export default function contextLine(pi: ExtensionAPI): void {
  let lastLine: string | undefined;
  let drawFrame: (() => void) | undefined;

  const update = (ctx: ExtensionContext): void => {
    if (!ctx.hasUI) return;
    try {
      const data = readLineData(ctx);
      if (!data) {
        drawFrame = undefined;
        return;
      }
      drawFrame = () => {
        try {
          const line = formatLine(data);
          if (line === lastLine) return;
          ctx.ui.setStatus(STATUS_KEY, line);
          lastLine = line;
        } catch {
          // 帧回调在 footer 定时器里，抛错会刷屏并把输入框冲掉。停掉这一帧，等下一次上下文更新再画。
          drawFrame = undefined;
        }
      };
      drawFrame();
    } catch {
      // 配置或模型数据异常时保留上一行，不能因为状态栏影响会话。
    }
  };

  pi.events.on("pi-footer:frame", () => drawFrame?.());
  pi.on("session_start", (_event, ctx) => update(ctx));
  pi.on("context", (_event, ctx) => update(ctx));
  pi.on("turn_end", (_event, ctx) => update(ctx));
  pi.on("agent_end", (_event, ctx) => update(ctx));
  pi.on("model_select", (_event, ctx) => update(ctx));
  pi.on("session_compact", (_event, ctx) => update(ctx));
  pi.on("session_tree", (_event, ctx) => update(ctx));
  pi.on("session_shutdown", (_event, ctx) => {
    drawFrame = undefined;
    lastLine = undefined;
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
  });
}

function readLineData(ctx: ExtensionContext): LineData | undefined {
  const usage = ctx.getContextUsage();
  const window = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
  if (window <= 0) return undefined;

  const tokens =
    typeof usage?.tokens === "number" && usage.tokens > 0 ? usage.tokens : undefined;
  const percent =
    tokens === undefined ? 0 : Math.max(0, Math.min(100, (tokens / window) * 100));
  const { cacheHitRate } = readSessionUsage(ctx);
  return { backend: currentBackend(), percent, tokens, window, cacheHitRate };
}

function formatLine({
  backend,
  percent,
  tokens,
  window,
  cacheHitRate
}: LineData): string {
  // 保留小数，点阵按半格精度表现填充边缘。
  const used = (percent / 100) * BAR_WIDTH;
  const sep = `${fg(SEP)} | ${RESET}`;
  const usage =
    tokens === undefined
      ? `${fg(MUTED)}--${fg(WINDOW_COLOR)}/${formatTokens(window)}${RESET}`
      : `${fg(TEXT)}${formatTokens(tokens)}${fg(WINDOW_COLOR)}/${formatTokens(window)} ` +
        `${fg(rampColor(percent / 100))}${Math.round(percent)}%${RESET}`;
  const hitRate = cacheHitRate === undefined ? "--" : `${cacheHitRate.toFixed(1)}%`;
  const stats = `${fg(CACHE_COLOR)}${CACHE_ICON} ${hitRate}${RESET}`;
  return (
    `${fg(backend === "billion" ? BILLION_COLOR : MAGIC_COLOR)}${ICON} ${backend}${RESET}` +
    sep +
    `${renderBar(used)} ${usage}` +
    sep +
    stats
  );
}

export function renderBar(used: number, now = Date.now()): string {
  const phase = (now % SWEEP_MS) / SWEEP_MS;
  const head = phase * Math.max(1, used - 1);
  let out = "";
  for (let index = 0; index < BAR_WIDTH; index += 1) {
    const fill = Math.max(0, Math.min(1, used - index));
    const ramp = rampColor((index + 0.5) / BAR_WIDTH);
    // 点阵始终满格：填充深度只通过颜色，边缘格按小数比例向轨道色靠。
    const ink = mixColor(DOT_TRACK, ramp, fill);
    const delta = index - head;
    const reach = delta >= 0 ? SWEEP_LEAD : SWEEP_TAIL;
    const distance = Math.abs(delta) / reach;
    const glow = fill > 0 && distance < 1 ? (1 - distance) ** 1.3 * fill : 0;
    out += `${fg(mixColor(ink, DOT_SWEEP, glow))}${DOT_GLYPH}`;
  }
  return `${out}${RESET}`;
}

function readSessionUsage(ctx: ExtensionContext): { cacheHitRate: number | undefined } {
  let input = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  for (const entry of ctx.sessionManager.getBranch() as unknown[]) {
    if (!entry || typeof entry !== "object") continue;
    const message = (entry as { message?: unknown }).message;
    if (!message || typeof message !== "object") continue;
    const record = message as { role?: unknown; usage?: unknown };
    if (record.role !== "assistant" || !record.usage || typeof record.usage !== "object") {
      continue;
    }
    const usage = record.usage as Record<string, unknown>;
    input += numberOrZero(usage.input);
    cacheRead += numberOrZero(usage.cacheRead);
    cacheWrite += numberOrZero(usage.cacheWrite);
  }
  const promptTokens = input + cacheRead + cacheWrite;
  return { cacheHitRate: promptTokens > 0 ? (cacheRead / promptTokens) * 100 : undefined };
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function currentBackend(): Backend {
  return (globalThis as Record<string, unknown>)[BACKEND_KEY] === "billion"
    ? "billion"
    : "magic";
}

function formatTokens(value: number): string {
  if (value < 1000) return `${Math.round(value)}`;
  if (value < 1_000_000) {
    const thousands = value / 1000;
    return `${thousands >= 10 ? Math.round(thousands) : thousands.toFixed(1)}k`;
  }
  const millions = value / 1_000_000;
  return `${millions >= 10 ? Math.round(millions) : millions.toFixed(1)}m`;
}

function rampColor(t: number): Rgb {
  for (let index = 0; index < RAMP.length - 1; index += 1) {
    const [start, from] = RAMP[index];
    const [end, to] = RAMP[index + 1];
    if (t <= end) return mixColor(from, to, (t - start) / (end - start));
  }
  return RAMP[RAMP.length - 1][1];
}

function mixColor(from: Rgb, to: Rgb, ratio: number): Rgb {
  return [
    Math.round(from[0] + (to[0] - from[0]) * ratio),
    Math.round(from[1] + (to[1] - from[1]) * ratio),
    Math.round(from[2] + (to[2] - from[2]) * ratio)
  ];
}

function fg(rgb: Rgb): string {
  return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
}
