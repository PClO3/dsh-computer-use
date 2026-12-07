/**
 * lib/scroll-units.js —— 滚动的**单位**，只此一处。
 *
 * 背景（2026-12-02 实测，见 report.md D8）：
 *   pyautogui 在 Windows 上是把 `scroll(amount)` 的 amount **原样**当
 *   mouse_event 的 dwData 发出去的（`_pyautogui_win._scroll` → `_sendMouseEvent(
 *   MOUSEEVENTF_WHEEL, ..., dwData=clicks)`），而 Windows 的滚轮单位是
 *   **一格 = WHEEL_DELTA = 120**。于是模型传 amount=30/37/100 时，
 *   实际只发了 1/4~5/6 格 —— 页面几乎不动，"翻一屏"根本翻不过去。
 *
 * 本模块把三件事钉在同一个地方，工具说明、默认值、换算都从这里取：
 *   1. 一格 = 120 个滚轮增量（WHEEL_DELTA_PER_GRAD）；
 *   2. amount 的单位就是"格"，默认 5 格；
 *   3. "几屏"→"几格"的换算（一屏多少格可配，默认实测值）。
 *
 * 实测（Chrome --app，1187×865 CSS 视口，dpr=2，Windows 200% 缩放）：
 *   1 格 = 100 CSS px = 200 物理 px；一屏 865 CSS px ≈ 8.65 格。
 *   Chrome 的"一格 100px"是**稳定**的（与 dpr、窗口高等无关），
 *   "一屏多少格"随窗口高度变，所以它必须是可配的近似值，不是物理常量。
 */

/** Windows 滚轮一格 = 120 个 dwData 单位（WHEEL_DELTA）。 */
export const WHEEL_DELTA_PER_GRAD = 120;

/** 不给 amount 时的默认格数。 */
export const DEFAULT_SCROLL_GRADS = 5;

/** 一次滚动最多几屏（防手滑：pages=100 会把页面翻飞）。 */
export const MAX_SCROLL_PAGES = 10;

/** 一屏 ≈ 多少格。默认值是 2026-12-02 在本机量的（865 CSS px 视口 = 8.65 格，
 *  取整 9）；换机器/换窗口高度会偏，用 config.scrollGradsPerScreen 覆盖。 */
export const DEFAULT_GRADS_PER_SCREEN = 9;

/** 一格的滚动距离（CSS px）——只用于说明文案，不参与换算。Chrome 实测 100。 */
export const DEFAULT_PX_PER_GRAD = 100;

/** 缺省方向：**down**（向下/往文档后面翻）。工具说明里写死的也是这个值。 */
export const DEFAULT_SCROLL_DIRECTION = "down";

/**
 * 归一 `direction`：去首尾空白 + 转小写；未给（undefined / null / 空串）用默认 down。
 * 其它任何值（"sideways"、拼错）**抛错**，绝不静默当成某个方向
 * —— 静默归一会让"以为在向下翻、实际向上"这种错误没有任何反馈（N3）。
 */
export function normalizeDirection(raw) {
  if (raw === undefined || raw === null) return DEFAULT_SCROLL_DIRECTION;
  const s = String(raw).trim().toLowerCase();
  if (s === "") return DEFAULT_SCROLL_DIRECTION;
  if (s === "up" || s === "down") return s;
  throw new Error(`direction 只认 "up" / "down"（缺省 = ${DEFAULT_SCROLL_DIRECTION}），收到 ${JSON.stringify(raw)}`);
}

/**
 * 把配置里的 scrollGradsPerScreen 归一成**≥1 的整数**格数；不合法就回默认值。
 *
 * ★ P3 · M20：以前只有 `v > 0` 就 `Math.round(v)` —— 配置 0.3 会 round 成 0：
 *   · `SCROLL_DEFAULT_PERCENT = 5 / 0 * 100 = Infinity` ⇒ 工具说明写成「≈ Infinity% 屏高」；
 *   · `scrollPlan` 里 `Math.max(1, Math.round(pages * 0))` 恒等于 1 ⇒ 模型传 pages=1
 *     也只滚 1 格（100 CSS px），「几屏」这个换算彻底失效。
 *   现在小于 1 的标定值按 1 格/屏处理（最保守），并沿用 D8 实测的默认 9 格/屏。
 *   0 / 负数 / NaN / 字符串仍回默认值（老行为）。
 */
export function gradsPerScreen(raw) {
  const v = Number(raw);
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_GRADS_PER_SCREEN;
  return Math.max(1, Math.round(v));
}

/** 格 → Windows 滚轮增量（这就是要发给 mouse_event 的 dwData）。 */
export function gradsToWheelDelta(grads) {
  return Math.round(grads) * WHEEL_DELTA_PER_GRAD;
}

/**
 * 把模型给的一条 scroll 参数换算成"要执行什么"。**纯函数**，不碰 IO。
 *
 * 规则（与改前逐条对齐，只有单位变了）：
 *   · pages 与 amount 只能给一个；
 *   · pages 必须 >0；0 与负数都拒（"往回滚"用 direction:"up"，不用负号）；
 *   · pages > MAX_SCROLL_PAGES 拒；
 *   · 都不给 → amount = DEFAULT_SCROLL_GRADS（5 格）；
 *   · 换算后至少 1 格（pages=0.05 也是 1 格，不会变成 0）；
 *   · 总量封顶 MAX_SCROLL_PAGES 屏（amount 直接给大了也挡）；
 *   · direction 只认 up/down（trim + 小写归一），缺省 down；未知值**抛错**。
 *
 * 返回 { grads, wheelDelta, pages?, direction }；wheelDelta 是**带符号**的。
 * 抛出的错误文案直接给模型看（中文、带收到的值）。
 */
export function scrollPlan(raw = {}, opts = {}) {
  const gps = gradsPerScreen(opts.gradsPerScreen);
  const maxPages = Number.isFinite(opts.maxPages) && opts.maxPages > 0
    ? opts.maxPages : MAX_SCROLL_PAGES;
  const pagesGiven = raw.pages !== undefined && raw.pages !== null;
  const amountGiven = raw.amount !== undefined && raw.amount !== null;
  if (pagesGiven && amountGiven) {
    throw new Error("scroll 的 pages 与 amount 只能给一个（pages 是「几屏」，amount 是格数）");
  }

  let grads;
  let pages;
  if (pagesGiven) {
    pages = Number(raw.pages);
    if (!Number.isFinite(pages) || pages <= 0) {
      throw new Error(`pages 必须是正数（0.8 = 八成屏），收到 ${JSON.stringify(raw.pages)}`);
    }
    if (pages > maxPages) {
      throw new Error(`pages=${pages} 太大（${maxPages} 屏 = ${maxPages * gps} 格），一次滚动别超过 ${maxPages} 屏`);
    }
    grads = Math.max(1, Math.round(pages * gps));
  } else if (amountGiven) {
    grads = Math.round(Number(raw.amount));
    if (!Number.isFinite(grads) || grads <= 0) {
      throw new Error(`amount 必须是正数（单位是格，1 格 = ${WHEEL_DELTA_PER_GRAD} 滚轮增量），`
        + `收到 ${JSON.stringify(raw.amount)}；往回滚用 direction:"up"`);
    }
  } else {
    grads = DEFAULT_SCROLL_GRADS;
  }

  if (grads > maxPages * gps) {
    throw new Error(`${grads} 格太大（${maxPages} 屏 = ${maxPages * gps} 格），一次滚动别超过 ${maxPages} 屏`);
  }

  const direction = normalizeDirection(raw.direction);
  // Windows 的约定：dwData 正 = 滚轮向前 = 页面向**上**。所以 down 取负，
  // 与 cu-act.py 的 `if direction == "down": amount = -amount` 同一个符号。
  const wheelDelta = (direction === "up" ? 1 : -1) * gradsToWheelDelta(grads);
  return pagesGiven
    ? { grads, wheelDelta, pages, direction }
    : { grads, wheelDelta, direction };
}
