/**
 * cu-kill.js —— 终止一棵进程树（Windows），任务单 10（M5a + M5c）。
 *
 * 为什么需要它：
 *   Node 只握有"直接子进程"的句柄。超时只 `child.kill()` 会留下孙进程 —— 最典型的是
 *   cu-probe.py 里那句 `subprocess.run(["powershell.exe", ...])`：python 一死，那个
 *   powershell 继续挂在 UIA 上，而且**每次超时留一批**。静默、不报错、只让机器变慢。
 *
 * 为什么不能只靠 `taskkill /T /F`：
 *   ① 顺序问题：先 `child.kill()` 再 `taskkill /T`，父一死 /T 就找不到树了（M5a）。
 *      本模块一律**父还活着时**动手，且**先子孙、后根**。
 *   ② 权限问题：受限令牌/沙箱下 taskkill 直接被拒（本机实测 `ERROR: Access denied`，
 *      退出码 1）。所以失败必须降级，不能当错误往上抛，更不能卡住调用。
 *
 * 降级手段（不新增第三方依赖）：
 *   lib/cu-killtree.ps1 用 ntdll!NtQuerySystemInformation 枚举全部进程的亲子关系
 *   （不碰 WMI/RPC，受限令牌下也能用；CIM 在本机被拒、wmic 已被系统移除），
 *   再由 Node 侧 `process.kill(pid)` 逐个补杀 —— 按 pid 杀**不需要** taskkill。
 *
 * 诚实条款：杀完要**核实**（`process.kill(pid, 0)`），把还活着的 pid 放进
 *   `report.residual` 交回去。枚举不可用时 `verified:false`，不许假装干净。
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KILLTREE_PS1 = path.join(HERE, "cu-killtree.ps1");

/** 枚举子孙的上限。实测（本机，冷启动 + Add-Type 编译）约 0.6s，3000ms 是宽裕值。 */
const ENUM_CAP_MS = 3000;
/** taskkill 自己退出的上限：被拒时它几十毫秒就返回，这里只是防它卡死。 */
const TASKKILL_CAP_MS = 400;
/** TerminateProcess 之后给系统一点回收时间，立刻查会读到"还没死"。 */
const VERIFY_SETTLE_MS = 120;
/**
 * 一棵树清理的总上限。超了就带着"没核实完"的结论返回 —— 调用方（工具返回）绝不能
 * 因为杀进程而卡住。同时这也是既有测试 `abort 后 1s 内返回` 那条断言的余量来源。
 */
export const KILL_TOTAL_CAP_MS = 4200;

/** 同一个 child 只杀一次：内层超时与外壳超时会撞车，第二次必须复用第一次的结果。 */
const KILL_MEMO = Symbol("dsh-cu-n1.killTree");

const errText = (e) => String(e?.message ?? e ?? "");
/**
 * 等待。⚠️ 这里**不 unref**：杀完子孙之后事件循环里可能一个句柄都不剩了，
 * unref 的定时器不会触发，`await` 会永远挂着（实测踩过：unsettled top-level await）。
 * 每个定时器都在 settle 时清掉，不会拖住进程。
 */
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** pid 还活着吗。EPERM = 存在但碰不到（也算活着）。 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

/** 等一个子进程退出；到上限就连它一起收掉，绝不让调用方无限等。 */
function waitExit(child, capMs) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      fin({ timeout: true });
    }, capMs);
    child.on?.("error", (e) => fin({ error: errText(e) }));
    child.on?.("close", (code) => fin({ code }));
  });
}

/**
 * 拍一张"这棵树下有谁"的快照。父还活着时才有意义。
 * @returns {{ok:boolean, method?:string, descendants:number[], error?:string}}
 */
async function enumerateDescendants(rootPid, dir) {
  if (process.platform !== "win32") return { ok: false, descendants: [], error: "not-win32" };
  const outPath = path.join(dir, `killtree-${rootPid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`);
  try { await mkdir(dir, { recursive: true }); } catch { /* 建不出来就交给 PS 自己试 */ }
  let child;
  try {
    child = spawn("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", KILLTREE_PS1,
      "-RootPid", String(rootPid),
      "-OutPath", outPath,
    ], { windowsHide: true, stdio: "ignore" });
  } catch (e) {
    // 受限环境下 spawn 可能**同步抛**（实测 EPERM），不能让它变成未捕获异常。
    return { ok: false, descendants: [], error: "spawn: " + errText(e) };
  }
  try {
    const r = await waitExit(child, ENUM_CAP_MS);
    if (r.timeout) return { ok: false, descendants: [], error: "enum-timeout" };
    let raw = "";
    try {
      raw = await readFile(outPath, "utf8");
    } catch {
      return { ok: false, descendants: [], error: `no-out-file(exit=${r.code ?? "?"}${r.error ? ", " + r.error : ""})` };
    }
    let json;
    try { json = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch { return { ok: false, descendants: [], error: "bad-json" }; }
    if (json?.ok !== true) return { ok: false, descendants: [], error: String(json?.error ?? "unknown") };
    const seen = new Set();
    const pids = [];
    for (const x of (Array.isArray(json.descendants) ? json.descendants : [])) {
      const pid = Number(x);
      if (!Number.isInteger(pid) || pid <= 0 || pid === rootPid || seen.has(pid)) continue;
      seen.add(pid);
      pids.push(pid);
    }
    return { ok: true, method: String(json.method ?? "?"), descendants: pids };
  } finally {
    rm(outPath, { force: true }).catch(() => {});
  }
}

/** 官方树杀。失败（被拒/权限/pid 已消失）只是**一个事实**，不抛。 */
function runTaskkill(pid) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } catch (e) {
      resolve({ ok: false, error: "spawn: " + errText(e) });
      return;
    }
    waitExit(child, TASKKILL_CAP_MS).then((r) => {
      if (r.error) resolve({ ok: false, error: r.error });
      else if (r.timeout) resolve({ ok: false, error: "taskkill-timeout" });
      else resolve({ ok: r.code === 0, code: r.code });
    });
  });
}

/**
 * 杀掉 rootPid 这一棵树，并核实。
 *
 * 顺序（任务单 10 第 2 条：**或者**用不会因父死而失效的手段）：
 *   ① taskkill /PID x /T /F（父还活着时先试官方树杀；生产环境 ~50ms，被拒也只几十毫秒）
 *   ② 杀根（句柄杀，不依赖 OpenProcess 权限）—— **先让根死**，调用方立刻能往下走
 *   ③ 拍子孙快照：Windows **不会**重新挂父，父死后孙进程的 ParentProcessId 仍指向旧 pid，
 *      所以这一步在②之后照样找得到孤儿（本机实测：python 被杀后仍枚举出它起的 powershell）
 *   ④ 倒序杀后代（深的先死）
 *   ⑤ 停顿后逐个核实，残留进 report.residual
 *
 * 之所以不是"先枚举再杀根"：枚举要起一次 PowerShell（本机约 0.8s），而工具的超时路径
 * 必须立刻返回（既有测试 `abort 后 1s 内返回` 就卡在这 0.8s 上）。先杀根 + PPID 递归
 * 两头都占：调用方不等人，树照样一棵不剩。
 *
 * 永不 reject；任何一步失败都记进 report，不往上抛。
 * @param {number} rootPid
 * @param {{tmpDir?:string, rootKiller?:() => void}} [opts]
 *        rootKiller：根的杀法。调用方有 child 句柄时传它（句柄杀不吃 OpenProcess 权限）。
 */
export async function killProcessTree(rootPid, opts = {}) {
  const report = {
    rootPid,
    snapshot: "unavailable",
    descendants: 0,
    killed: 0,
    taskkill: "skipped",
    residual: [],
    verified: false,
  };
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    report.snapshotError = "bad-pid";
    return report;
  }
  const dir = typeof opts.tmpDir === "string" && opts.tmpDir ? opts.tmpDir : tmpdir();

  // ① 官方树杀：父还活着才有意义；被拒只记账（沙箱里实测 exit 1 / Access denied）
  const tk = await runTaskkill(rootPid);
  report.taskkill = tk.ok ? "ok" : String(tk.error ?? `exit ${tk.code ?? "?"}`);

  // ② 杀根：立刻
  try {
    if (typeof opts.rootKiller === "function") opts.rootKiller();
    else process.kill(rootPid);
  } catch { /* 已经没了 */ }

  // ③ 快照（父死后仍有效）。taskkill 成功时这里会是空的 —— 记下来，别让人误读成"本来就没有"
  const snap = await enumerateDescendants(rootPid, dir);
  if (snap.ok) {
    report.snapshot = tk.ok ? "post-taskkill" : snap.method;
    report.descendants = snap.descendants.length;
  } else {
    report.snapshotError = snap.error;
  }
  const pids = snap.ok ? snap.descendants : [];

  // ④ 补杀快照里的后代：倒序 = 深的先死
  for (const pid of [...pids].reverse()) {
    try { process.kill(pid); report.killed++; } catch { /* 已经没了 / 碰不到 */ }
  }

  // ⑤ 核实：不算账 = 假装干净
  await delay(VERIFY_SETTLE_MS);
  report.verified = snap.ok === true;
  const watch = snap.ok ? [...pids, rootPid] : [rootPid];
  report.residual = watch.filter(isPidAlive);
  return report;
}

/**
 * 杀掉一个 child_process 子进程**及其所有子孙**。
 * 同一个 child 重复调用会复用第一次的结果（内层超时与外壳取消会撞车）。
 * 永不 reject；非 Windows 或无 pid 时退化成 child.kill()。
 * @returns {Promise<object|null>}
 */
export function killChildTree(child, opts = {}) {
  if (!child) return Promise.resolve(null);
  if (process.platform !== "win32" || !Number.isInteger(child.pid) || child.pid <= 0) {
    try { child.kill(); } catch { /* ignore */ }
    return Promise.resolve(null);
  }
  if (!child[KILL_MEMO]) {
    const p = killProcessTree(child.pid, {
      ...opts,
      rootKiller: () => { try { child.kill(); } catch { /* ignore */ } },
    }).catch(() => null);
    child[KILL_MEMO] = Promise.race([p, delay(KILL_TOTAL_CAP_MS).then(() => null)]);
  }
  return child[KILL_MEMO];
}
