# cu-act.py - execute one mouse/keyboard action via pyautogui.
# Usage: python cu-act.py <action.json>
# action.json: {"action": "...", "x": .., "y": .., "text": .., "key": ..,
#               "direction": "up"|"down", "amount": <格>, "clicks": ..}
#   amount 的单位是**格**（1 格 = 1 个滚轮刻度 = 120 个 dwData 增量），见下方 WHEEL_DELTA。
# Prints one JSON line to stdout (UTF-8). Never raises: errors go to the JSON.
import ctypes
import ctypes.wintypes as wt
import json
import os
import sys
import time

# DPI awareness BEFORE pyautogui so all coordinates are physical pixels.
u32 = ctypes.WinDLL("user32", use_last_error=True)
u32.SetProcessDPIAware.restype = wt.BOOL
u32.SetProcessDPIAware()
u32.GetForegroundWindow.restype = wt.HWND
u32.GetForegroundWindow.argtypes = []

import pyautogui  # noqa: E402  (after DPI pinning)

pyautogui.FAILSAFE = True  # slam mouse to (0,0) aborts with FailSafeException
pyautogui.PAUSE = 0.02

# ---- 滚轮单位（D8）--------------------------------------------------------
# Python 侧的单位是"格"：一格 = 1 个滚轮刻度 = WHEEL_DELTA = 120 个 dwData 单位。
# 为什么必须在这里乘：pyautogui 在 Windows 上是把 scroll(amount) 的 amount
# **原样**当 dwData 发给 mouse_event 的（pyautogui/_pyautogui_win.py: _scroll →
# _sendMouseEvent(MOUSEEVENTF_WHEEL, ..., dwData=clicks)），它不做"格 → 120"的换算。
# 所以 amount=30/37/100 以前只发了 1/4~5/6 格，页面几乎不动（审计里 223 次滚动
# obsChanged 全 false 就是这么来的）。2026-12-02 实测：1 格 = 100 CSS px（Chrome）。
# CU_WHEEL_DELTA 只给标定/负对照用：设成 1 就退回改前的坏行为（A8 靠它）。
WHEEL_DELTA = int(os.environ.get("CU_WHEEL_DELTA", "120") or 120)
DEFAULT_SCROLL_GRADS = 5

# ---- type 的分流阈值（N2）-------------------------------------------------
# pyautogui.write 在 Windows 上是**逐字符** keybd_event + interval 睡眠
# （0.012s/字符，另加每次按键开销）⇒ 约 1500 字符就撞上单条动作 20s 超时，
# 进程被杀后目标框里只留半截文本，模型重试还会把前半段再打一遍。
# 非 ASCII 早就走剪贴板（瞬间完成）；ASCII 超过这个阈值也走同一条路。
# CU_ASCII_TYPE_MAX 只给负对照/标定用：设成一个很大的数就退回改前的逐字符路径。
ASCII_TYPE_MAX = int(os.environ.get("CU_ASCII_TYPE_MAX", "200") or 200)

# ---- 输入目标护栏（cu-guard）----------------------------------------------
# cu_act 是插件单独 spawn 的进程，别的护栏不会自动继承过来，所以这里必须自己装一份：
# 注入之前先看目标窗口属于哪个进程、有没有提权 ——
# 管理员窗口 / UAC 弹窗 / 任务管理器 / 终端类窗口一律不许碰。
# 装不上就**拒绝执行**（fail closed），不能"装不上就裸奔"。
try:
    import importlib.util as _ilu
    import os as _cu_os          # cu-act.py 本身没有 import os，这里自带
    _cu_guard_dir = _cu_os.path.dirname(_cu_os.path.abspath(__file__))
    _spec = _ilu.spec_from_file_location(
        "cu_guard", _cu_os.path.join(_cu_guard_dir, "cu-guard.py"))
    _cu_guard = _ilu.module_from_spec(_spec)
    sys.modules["cu_guard"] = _cu_guard
    _spec.loader.exec_module(_cu_guard)
    _cu_wd = (_cu_os.path.dirname(_cu_os.path.abspath(sys.argv[1]))
              if len(sys.argv) > 1 else _cu_os.getcwd())
    _cu_pol = _cu_os.path.join(_cu_guard_dir, "cu-guard.policy.json")
    _cu_info = _cu_guard.install_gui_only(
        workdir=_cu_wd, policy_path=(_cu_pol if _cu_os.path.isfile(_cu_pol) else None))
    if not _cu_info.get("guiGuard"):
        raise RuntimeError("guiGuard 未生效")
except Exception as _cu_e:  # noqa: BLE001
    sys.stderr.write("[cu-guard] cu-act 护栏装载失败，拒绝执行: %r\n" % (_cu_e,))
    print(json.dumps({"ok": False, "action": "guard",
                      "error": "输入目标护栏装载失败，已拒绝执行: %r" % (_cu_e,)},
                     ensure_ascii=False))
    sys.exit(3)

# --- 64-bit-safe clipboard (declare restype/argtypes: handles are 64-bit) ---
k32 = ctypes.WinDLL("kernel32", use_last_error=True)
u32.OpenClipboard.argtypes = [wt.HWND]
u32.SetClipboardData.restype = wt.HANDLE
u32.SetClipboardData.argtypes = [wt.UINT, wt.HANDLE]
k32.GlobalAlloc.restype = wt.HGLOBAL
k32.GlobalAlloc.argtypes = [wt.UINT, ctypes.c_size_t]
k32.GlobalLock.restype = wt.LPVOID
k32.GlobalLock.argtypes = [wt.HGLOBAL]
k32.GlobalUnlock.argtypes = [wt.HGLOBAL]
CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002


def set_clipboard_text(text: str) -> None:
    last_err = None
    for _ in range(10):
        if u32.OpenClipboard(None):
            break
        last_err = ctypes.get_last_error()
        time.sleep(0.1)
    else:
        raise OSError(f"OpenClipboard failed (last_error={last_err})")
    try:
        u32.EmptyClipboard()
        size = (len(text) + 1) * 2
        h = k32.GlobalAlloc(GMEM_MOVEABLE, size)
        if not h:
            raise OSError("GlobalAlloc failed")
        p = k32.GlobalLock(h)
        if not p:
            raise OSError("GlobalLock failed")
        try:
            ctypes.memmove(p, ctypes.create_unicode_buffer(text), size)
        finally:
            k32.GlobalUnlock(h)
        if not u32.SetClipboardData(CF_UNICODETEXT, h):
            raise OSError("SetClipboardData failed")
    finally:
        u32.CloseClipboard()


def find_dsh_windows():
    """Top-level windows whose title is/ends with 'DeepSeek Harness' (the dsh
    desktop app titles itself '<session> — DeepSeek Harness'). Topmost first."""
    results = []

    @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def cb(hwnd, lparam):
        if not u32.IsWindowVisible(hwnd):
            return True
        buf = ctypes.create_unicode_buffer(256)
        u32.GetWindowTextW(hwnd, buf, 256)
        t = buf.value.strip()
        if t == "DeepSeek Harness" or t.endswith("— DeepSeek Harness") or t.endswith("- DeepSeek Harness"):
            results.append((hwnd, t))
        return True

    u32.EnumWindows(cb, 0)
    return results


# ══════════════════════════════════════════════════════════════════════════
# 零成本观察：动作前后各拍一张"窗口快照"，全在**本进程**内用 ctypes 做完。
#
# 为什么必须免费：
#   实测模型 33.8% 的点击是裸坐标，而"点完不知道点到啥"正是最贵的困惑
#   （它会再截一张图 ≈1000 token 来确认）。可如果每步都额外起一次 PowerShell/Python
#   去查，那是 0.3~1.5s —— 比它自己截图还慢，模型必然不用。
#   这里用的是 EnumWindows / WindowFromPoint / GetForegroundWindow，纯 user32 调用，
#   微秒级，不加载任何程序集、不起任何进程。
#
# 它给不了什么（要诚实）：**给不出"这个坐标底下是哪个 UI 元素"** —— 那是 UIA 的活，
#   由常驻服务另起一次（见 index.js 的 pointAt），拿不到就静默跳过。
#   这里只回答"那个坐标属于哪个顶层窗口"和"界面整体变没变"。
# ══════════════════════════════════════════════════════════════════════════
u32.EnumWindows.restype = wt.BOOL
u32.EnumWindows.argtypes = [ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM), wt.LPARAM]
u32.IsWindowVisible.argtypes = [wt.HWND]
u32.IsWindowVisible.restype = wt.BOOL
u32.GetWindowTextLengthW.argtypes = [wt.HWND]
u32.GetWindowTextLengthW.restype = ctypes.c_int
u32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
u32.GetWindowTextW.restype = ctypes.c_int
u32.GetClassNameW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
u32.GetClassNameW.restype = ctypes.c_int
u32.WindowFromPoint.argtypes = [wt.POINT]
u32.WindowFromPoint.restype = wt.HWND
u32.GetAncestor.argtypes = [wt.HWND, ctypes.c_uint]
u32.GetAncestor.restype = wt.HWND
GA_ROOT = 2
# ★ P3 · M18：前台校验要用的两件事
u32.GetWindow.argtypes = [wt.HWND, ctypes.c_uint]
u32.GetWindow.restype = wt.HWND
GW_OWNER = 4
u32.IsWindow.argtypes = [wt.HWND]
u32.IsWindow.restype = wt.BOOL
# 任务栏/桌面这一类"壳窗口"天生不是被激活的应用窗口：点它们属于正常用法，
# 判定改用"坐标底下必须就是它"（被别的窗口盖住时照样拒）。
SHELL_CLASSES = {"Shell_TrayWnd", "Shell_SecondaryTrayWnd"}
DESKTOP_CLASSES = {"Progman", "WorkerW"}
CLICK_ACTIONS = ("click", "double_click", "right_click", "drag")


class TargetNotForeground(Exception):
    """目标窗口不在前台 ⇒ 拒绝点击（P3 · M18）。带机器可读的现场信息。"""

    def __init__(self, info):
        super().__init__(info.get("message") or "目标窗口不在前台，已拒绝点击")
        self.info = info


def _win_title(hwnd) -> str:
    n = u32.GetWindowTextLengthW(hwnd)
    if n <= 0:
        return ""
    buf = ctypes.create_unicode_buffer(n + 1)
    u32.GetWindowTextW(hwnd, buf, n + 1)
    return buf.value.strip()


def _win_class(hwnd) -> str:
    buf = ctypes.create_unicode_buffer(256)
    u32.GetClassNameW(hwnd, buf, 256)
    return buf.value.strip()


def snap_windows() -> dict:
    """当前所有**可见且有标题**的顶层窗口 {标题: hwnd}。"""
    out = {}
    try:
        @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
        def cb(hwnd, lparam):
            try:
                if not u32.IsWindowVisible(hwnd):
                    return True
                t = _win_title(hwnd)
                if t:
                    out[t] = hwnd
            except Exception:  # noqa: BLE001
                pass
            return True
        u32.EnumWindows(cb, 0)
    except Exception:  # noqa: BLE001
        pass
    return out


# ── 画面级证据（任务单 D4）──────────────────────────────────────────────────
# 窗口标题能证明的只有"前台窗口/窗口集合变没变"；网页内部的点击/输入/滚动它一律看不见。
# 这里用 cu-vis.py（PrintWindow + PW_RENDERFULLCONTENT，不抢焦点、被遮挡也能截）
# 在动作前后各拍一张目标窗口的画面，比较像素差异。
# ★ 只在**单动作**路径做：批量路径本来就不产 obs（20 条 ×3 帧 ≈ 4s，不值当）。
# ★ 任何异常都退化成"没证据"(None)，绝不把"没拍到"说成"没变化"。
#
# ★ cu_vis 白名单（2026-12-02）：只有**会改页面**的动作才值得拍。
#   move / focus_dsh 不动页面，前后两帧必然一样 —— 拍它纯属白花约 330ms。
#   ⚠️ 这份名单是**执行点**（JS 侧那份只用来对齐说明/测试）；改这里才算真改了行为。
VIS_ACTIONS = frozenset({"click", "double_click", "right_click", "type", "key", "scroll", "drag"})
# JS 侧 cu_vis 下发的开关（vis=False = 关掉了）。**缺省为拍**：直接调本脚本、
# 或老版本 JS 不带这个字段时，行为与以前一致。
def vis_plan(a: dict) -> str:
    """"on" = 该拍；"off" = 开关关了；"skip-action" = 这个动作不在白名单里。"""
    if a.get("vis", True) is False:
        return "off"
    if a.get("action") not in VIS_ACTIONS:
        return "skip-action"
    return "on"
def _load_vis():
    try:
        import importlib.util as _ilu
        p = _cu_os.path.join(_cu_os.path.dirname(_cu_os.path.abspath(__file__)), "cu-vis.py")
        if not _cu_os.path.isfile(p):
            return None
        s = _ilu.spec_from_file_location("cu_vis", p)
        m = _ilu.module_from_spec(s)
        s.loader.exec_module(m)
        return m
    except Exception as e:  # noqa: BLE001 - 没 PIL / 文件缺 → 只是没有这条证据
        sys.stderr.write("[cu-vis] 画面级证据不可用: %r\n" % (e,))
        return None



def window_at(x: int, y: int) -> dict:
    """(x,y) 属于哪个顶层窗口。取不到就返回空 dict，绝不抛。"""
    try:
        hwnd = u32.WindowFromPoint(wt.POINT(int(x), int(y)))
        if not hwnd:
            return {}
        root = u32.GetAncestor(hwnd, GA_ROOT) or hwnd
        title = _win_title(root) or _win_title(hwnd)
        cls = _win_class(root) or _win_class(hwnd)
        return {k: v for k, v in (("title", title), ("class", cls)) if v}
    except Exception:  # noqa: BLE001
        return {}


def _root_of(hwnd) -> int:
    try:
        h = int(hwnd or 0)
        if h <= 0:
            return 0
        r = u32.GetAncestor(h, GA_ROOT)
        return int(r or h)
    except Exception:  # noqa: BLE001
        return 0


def _owner_chain_has(hwnd, target) -> bool:
    """hwnd 的 owner 链里有没有 target（菜单/下拉这类"被拥有但不激活"的窗口）。"""
    try:
        h = int(hwnd or 0)
        t = int(target or 0)
        for _ in range(8):
            if h <= 0 or t <= 0:
                return False
            if h == t:
                return True
            h = int(u32.GetWindow(h, GW_OWNER) or 0)
        return False
    except Exception:  # noqa: BLE001
        return False


def _win_brief(hwnd) -> dict:
    try:
        h = int(hwnd or 0)
        if h <= 0:
            return {}
        return {"hwnd": h, "title": _win_title(h), "class": _win_class(h)}
    except Exception:  # noqa: BLE001
        return {}


def foreground_guard(a: dict) -> None:
    """按下鼠标之前核对「目标窗口还在不在前台」——不在就**拒绝点击**。

    ★ 为什么必须有（P3 · M18）：
      `find_text` 可能在 desktop 兜底里命中一个**后台窗口**的元素；那个坐标此刻
      可能正被另一个窗口盖着。旧实现照点，于是点击落到上层窗口上（静默点错，
      模型还以为点到了目标）。用户拍板的规则是：**不带到前台、不照点，直接拒绝并说明**。

    判定（目标窗口 = 找到元素的那个顶层窗口，由 cu-uia.ps1 的 winHwnd 带下来）：
      · 目标是普通应用窗口：要求 (a) 它就是前台窗口（或前台窗口拥有的弹出菜单），
        且 (b) 坐标底下确实还是它（没被别的窗口盖住）；
      · 目标是任务栏/桌面：它们从来不是"前台应用窗口"，改判 (b)：坐标底下必须是它
        （同类壳窗口视为同一个，如 Progman/WorkerW）；
      · 没有目标窗口身份（裸坐标 / 老后端）：只做 (b')「坐标底下就是前台窗口」这条弱校验，
        并在返回值里如实标注 checked="point"（不假装做了目标窗口核对）。
    """
    x, y = a.get("x"), a.get("y")
    if not isinstance(x, int) or not isinstance(y, int):
        return
    try:
        fg = int(u32.GetForegroundWindow() or 0)
    except Exception:  # noqa: BLE001
        return
    fg_root = _root_of(fg)
    try:
        ph = int(u32.WindowFromPoint(wt.POINT(x, y)) or 0)
    except Exception:  # noqa: BLE001
        ph = 0
    p_root = _root_of(ph)
    info = {
        "foregroundWindow": _win_brief(fg_root),
        "pointWindow": _win_brief(p_root),
        "x": x, "y": y,
    }
    target = a.get("target_hwnd")
    try:
        target = int(target or 0)
    except (TypeError, ValueError):
        target = 0
    cover = {"kind": "window", **(info.get("pointWindow") or {})}
    if target > 0:
        t_root = _root_of(target)
        info["targetWindow"] = _win_brief(t_root)
        info["checked"] = "target-window"
        tinfo = info["targetWindow"]
        t_class = tinfo.get("class", "")
        p_class = info["pointWindow"].get("class", "")
        covered_ok = bool(p_root) and (
            p_root == t_root
            or (t_class in SHELL_CLASSES and p_class in SHELL_CLASSES and p_class == t_class)
            or (t_class in DESKTOP_CLASSES and p_class in DESKTOP_CLASSES)
        )
        # ★ 2026-12-06（任务单 H）：坐标底下到底是不是**别的窗口**（不是目标窗口）。
        #   用来区分两种拒绝：「目标不在前台」和「目标在前台、但这一点被别的窗口盖住」。
        covered_by_other = (covered_ok is False) and bool(p_root) and bool(t_root) and p_root != t_root
        if t_class in SHELL_CLASSES or t_class in DESKTOP_CLASSES:
            ok = covered_ok
            info["fgOk"] = None
        else:
            fg_ok = (t_root == fg_root) or _owner_chain_has(t_root, fg_root)
            info["fgOk"] = fg_ok
            ok = fg_ok and covered_ok
        info["coveredByOther"] = covered_by_other
    else:
        # 裸坐标：拿不到"目标窗口"是谁，只能核对坐标底下就是前台
        info["checked"] = "point"
        ok = bool(p_root) and p_root == fg_root
        info["coveredByOther"] = False
    if ok:
        return
    t_name = (info.get("targetWindow") or {}).get("title") or "目标窗口"
    p_name = (info.get("pointWindow") or {}).get("title") or ""
    f_name = (info.get("foregroundWindow") or {}).get("title") or "(未知)"
    if target > 0 and info.get("fgOk") is True and info.get("coveredByOther") is True:
        # ★ 任务单 H：**地面真值记对了，就据此拒点**。
        #   目标窗口明明在前台，但 (x,y) 这一点属于另一个窗口 —— 上一版还把这种情况
        #   说成"目标窗口不在前台"（模型会去切前台，切了也没用），而且回执里不带
        #   "被谁盖住"。现在单列一个原因，并把覆盖者（窗口标题/类名/句柄）结构化带回去，
        #   让回执能说清「被另一个窗口 X 盖住」。
        info.update(
            refused=True,
            refusedReason="target-covered-window",
            cover=cover,
            message=(f"({x},{y}) 这一点被另一个窗口「{p_name or '(无标题)'}」盖住了 —— "
                     f"目标窗口「{t_name}」没有点中。已拒绝这次点击（没有按下鼠标）。"
                     f"先把「{p_name or '那个窗口'}」移开、或把目标窗口切到前台再重试。"),
            detail=f"refused click at ({x},{y}): target={t_name} covered_by={p_name}",
        )
        raise TargetNotForeground(info)
    info.update(
        refused=True,
        refusedReason="target-not-foreground",
        message=(f"目标窗口不在前台：{t_name}（当前前台是「{f_name}」）。"
                 f"已拒绝这次点击 —— 没有按下鼠标、也没有把窗口带到前台。"
                 f"先把目标窗口切到前台再重试。"),
        detail=f"refused click at ({x},{y}): target={t_name} foreground={f_name}",
    )
    raise TargetNotForeground(info)


def observe(before: dict, after: dict, a: dict) -> dict:
    """把前后两张快照压成"值得告诉模型的那几句"。没值得一提的就返回 {}。"""
    out = {}
    try:
        tb = _win_title(u32.GetForegroundWindow()) if before.get("fg") else ""
        ta = _win_title(u32.GetForegroundWindow()) if after.get("fg") else ""
        if tb or ta:
            out["titleBefore"] = tb
            out["titleAfter"] = ta
            out["fgSame"] = tb == ta
        b = before.get("wins") or {}
        f = after.get("wins") or {}
        opened = [k for k in f if k not in b]
        closed = [k for k in b if k not in f]
        if opened:
            out["opened"] = opened[:5]
        if closed:
            out["closed"] = closed[:5]
        # 点类的动作：那个坐标属于哪个窗口（裸坐标路唯一能拿到的身份信息）
        if a.get("action") in ("click", "double_click", "right_click", "move", "drag"):
            x, y = a.get("x"), a.get("y")
            if isinstance(x, int) and isinstance(y, int):
                p = window_at(x, y)
                if p:
                    out["atPoint"] = p
    except Exception:  # noqa: BLE001
        return {}
    return out


def take_snapshot() -> dict:
    try:
        return {"fg": u32.GetForegroundWindow(), "wins": snap_windows()}
    except Exception:  # noqa: BLE001
        return {}


def do_action(a: dict) -> dict:
    action = a.get("action", "")
    # ★ P3 · M18：点/拖这类**会按下鼠标**的动作，先核对目标窗口在不在前台。
    #   不在 ⇒ 抛 TargetNotForeground（拒绝；不按、不激活、不照点）。
    if action in CLICK_ACTIONS:
        foreground_guard(a)

    def verify_at(x, y, what):
        # pyautogui 不检查 SetCursorPos 的返回值;受限令牌下会静默失败。
        # 移动类动作后必须核实鼠标真的到位了。
        px, py = pyautogui.position()
        if abs(px - x) > 2 or abs(py - y) > 2:
            raise OSError(
                f"{what}: 鼠标未到位(请求 ({x},{y}),实际 ({px},{py}))。"
                "输入调用被系统拒绝——当前 python 可能受限,换 pythonPath 到有输入权限的解释器。")

    if action == "focus_dsh":
        wins = find_dsh_windows()
        if not wins:
            raise OSError("没找到 dsh 主窗口(标题以 'DeepSeek Harness' 结尾);窗口可能已关闭")
        hwnd, title = wins[0]  # Z 序最上面的那个
        u32.ShowWindow.argtypes = [wt.HWND, ctypes.c_int]
        u32.ShowWindow.restype = wt.BOOL
        u32.ShowWindow(hwnd, 9)  # SW_RESTORE:从最小化恢复(已在前台时无副作用)
        u32.SetForegroundWindow.restype = wt.BOOL
        u32.SetForegroundWindow.argtypes = [wt.HWND]
        u32.SetForegroundWindow(hwnd)
        if u32.GetForegroundWindow() != hwnd:
            # Windows 前台锁:后台进程直接切会被拒。发一个 Alt 键让系统认为有用户输入,再试。
            u32.keybd_event(0x12, 0, 0, 0)   # VK_MENU down
            u32.SetForegroundWindow(hwnd)
            u32.keybd_event(0x12, 0, 2, 0)   # VK_MENU up (KEYEVENTF_KEYUP)
        if u32.GetForegroundWindow() != hwnd:
            # 仍被拒:最小化再恢复 —— restore 必然置顶并接管前台。
            u32.ShowWindow(hwnd, 6)          # SW_MINIMIZE
            u32.ShowWindow(hwnd, 9)          # SW_RESTORE
        if u32.GetForegroundWindow() != hwnd:
            raise OSError(f"切前台失败(三招都被系统拒绝);目标窗口: {title}")
        return {"detail": f"dsh 主界面已带回前台: {title}"}
    if action == "click":
        pyautogui.click(x=a.get("x"), y=a.get("y"), clicks=int(a.get("clicks") or 1))
        verify_at(a.get("x"), a.get("y"), "click")
        return {"detail": f"click ({a.get('x')},{a.get('y')})"}
    if action == "double_click":
        pyautogui.click(x=a.get("x"), y=a.get("y"), clicks=2)
        verify_at(a.get("x"), a.get("y"), "double_click")
        return {"detail": f"double_click ({a.get('x')},{a.get('y')})"}
    if action == "right_click":
        pyautogui.click(x=a.get("x"), y=a.get("y"), button="right")
        verify_at(a.get("x"), a.get("y"), "right_click")
        return {"detail": f"right_click ({a.get('x')},{a.get('y')})"}
    if action == "type":
        text = a.get("text") or ""
        if not text:
            raise ValueError("type: text is empty")
        # ★ N2：短 ASCII 仍逐字符（不碰剪贴板）；长 ASCII 与非 ASCII 一起走剪贴板。
        #   代价：剪贴板被覆盖（与中文粘贴同一条路，返回值里写明了）。
        if text.isascii() and len(text) <= ASCII_TYPE_MAX:
            pyautogui.write(text, interval=0.012)
            return {"detail": f"type {len(text)} ascii chars"}
        set_clipboard_text(text)
        time.sleep(0.15)
        pyautogui.hotkey("ctrl", "v")
        return {"detail": f"paste {len(text)} chars (clipboard was overwritten)"}
    if action == "key":
        key = a.get("key") or ""
        if not key:
            raise ValueError("key: key name is empty")
        parts = [k.strip().lower() for k in key.split("+") if k.strip()]
        if len(parts) == 1:
            pyautogui.press(parts[0])
        else:
            pyautogui.hotkey(*parts)
        return {"detail": f"key {key}"}
    if action == "scroll":
        # amount 的单位是**格**（1 格 = 1 个滚轮刻度）；这里 ×120 才是 Windows 要的
        # dwData。direction=down 取负（Windows: 正=向上滚）。
        # ★ N3：这里是**最后一道**校验。JS 侧已把 direction 归一（trim+小写）后下发，
        #   但直接调本脚本、或老版本 JS 仍可能送进 "Down"/"sideways"/0/负数 ——
        #   以前这些全被静默吃掉（未知方向一律向上、amount=0 被 `or 5` 变成 5），
        #   模型因此"以为在向下翻、实际向上"且没有任何反馈。现在一律抛错。
        raw_dir = a.get("direction")
        direction = "down" if raw_dir in (None, "") else str(raw_dir).strip().lower()
        if direction not in ("up", "down"):
            raise ValueError(
                f"scroll: direction 只认 up/down（缺省 down），收到 {raw_dir!r}")
        raw = a.get("amount")
        if raw in (None, ""):
            amount = DEFAULT_SCROLL_GRADS
        else:
            try:
                amount = int(raw)
            except (TypeError, ValueError):
                raise ValueError(
                    f"scroll: amount 必须是正整数（单位是格，1 格 = {WHEEL_DELTA} 滚轮增量），"
                    f"收到 {raw!r}；往回滚用 direction=up")
        if amount <= 0:
            raise ValueError(
                f"scroll: amount 必须是正整数（单位是格，1 格 = {WHEEL_DELTA} 滚轮增量），"
                f"收到 {raw!r}；往回滚用 direction=up")
        if direction == "down":
            amount = -amount
        delta = amount * WHEEL_DELTA
        pyautogui.scroll(delta)
        return {"detail": f"scroll {amount} 格 ({delta} 滚轮增量)"}
    if action == "move":
        pyautogui.moveTo(a.get("x"), a.get("y"), duration=0.05)
        verify_at(a.get("x"), a.get("y"), "move")
        return {"detail": f"move ({a.get('x')},{a.get('y')})"}
    if action == "drag":
        pyautogui.moveTo(a.get("x"), a.get("y"), duration=0.05)
        verify_at(a.get("x"), a.get("y"), "drag")
        pyautogui.dragTo(a.get("x2"), a.get("y2"), duration=0.4, button="left")
        return {"detail": f"drag ({a.get('x')},{a.get('y')}) -> ({a.get('x2')},{a.get('y2')})"}
    raise ValueError(f"unknown action: {action}")


def run_batch(req: dict) -> dict:
    """单进程跑一整批动作。

    ★ 为什么必须这样（已核实成立）：
      原来 index.js 是**每条动作起一个 Python 进程** —— 20 条 = 20 次冷启动
      （每次还要 import pyautogui + 加载上千行护栏模块 + 写一条审计），估 10~20s；
      而且**批级没有总超时**。改成单进程后：一次冷启动跑完；
      护栏的修饰键状态在批内**天然连续**（不会被进程边界切断）；
      前面那条"修饰键残留窗口"也从"跨进程"缩小到"批内"。

    语义（与 JS 侧校验一致）：**整批先在 JS 侧全部校验**，任一条不合法整批拒绝；
    执行阶段按 stop_on_error 决定"遇错即停"还是"继续跑完"。
    """
    actions = req.get("actions") or []
    stop_on_error = bool(req.get("stop_on_error", True))
    results = []
    attempted = 0
    stopped_why = None
    for i, a in enumerate(actions):
        attempted += 1
        try:
            detail = do_action(a)
            results.append({"i": i, "action": a.get("action"), "ok": True, **detail})
        except pyautogui.FailSafeException:
            # 急停：不管 stop_on_error 是什么，立刻停 —— 这是用户把鼠标甩到 (0,0) 的意思
            results.append({"i": i, "action": a.get("action"), "ok": False,
                            "error": "FAILSAFE triggered: mouse at screen corner (0,0) - aborted"})
            stopped_why = "FAILSAFE 急停"
            break
        except TargetNotForeground as e:
            # ★ P3 · M18：整批里这一步被"前台校验"拒掉 —— 一条结果，不执行、不激活窗口
            results.append({"i": i, "action": a.get("action"), "ok": False, **e.info})
            if stop_on_error:
                stopped_why = "目标窗口不在前台（拒绝点击）"
                break
        except Exception as e:  # noqa: BLE001 - 报给模型，绝不崩
            results.append({"i": i, "action": a.get("action"), "ok": False,
                            "error": f"{type(e).__name__}: {e}"})
            if stop_on_error:
                stopped_why = "前序失败且 stop_on_error"
                break
    out = {
        "ok": all(r.get("ok") for r in results) and attempted == len(actions),
        "batch": True,
        "n": len(actions),
        "executed": attempted,
        "results": results,
    }
    if stopped_why is not None and attempted < len(actions):
        out["stoppedAt"] = attempted
        out["stoppedWhy"] = stopped_why
    return out


def main() -> int:
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        a = json.load(f)
    before = take_snapshot()
    is_batch = isinstance(a.get("actions"), list)
    # 批量本来就不产 obs；单动作再看 cu_vis 开关与动作白名单。
    plan = "batch" if is_batch else vis_plan(a)
    vis_mod = _load_vis() if plan == "on" else None
    vis_state = None
    if vis_mod is not None:
        try:
            vis_state = vis_mod.watch_start(vis_mod.target_hwnd(a, before.get("fg")))
        except Exception:  # noqa: BLE001 - 取不到就当没有这条证据
            vis_state = None
    if is_batch:
        out = run_batch(a)
    else:
        out = {"ok": False}
        try:
            detail = do_action(a)
            out.update(ok=True, action=a.get("action"), **detail)
        except pyautogui.FailSafeException:
            out.update(error="FAILSAFE triggered: mouse at screen corner (0,0) - aborted")
        except TargetNotForeground as e:
            # ★ P3 · M18：拒绝要能被上层识别（refused/refusedReason + 现场），
            #   而不是混成一条普通的 "TypeError: ..." 失败。
            out.update(ok=False, action=a.get("action"), **e.info)
        except Exception as e:  # noqa: BLE001 - report to the model, never crash
            out.update(error=f"{type(e).__name__}: {e}")
    after = take_snapshot()
    obs = observe(before, after, a)
    if vis_mod is not None and vis_state is not None:
        try:
            obs["vis"] = vis_mod.watch_finish(vis_state)
        except Exception as e:  # noqa: BLE001
            obs["vis"] = {"changed": None, "reason": f"{type(e).__name__}: {e}", "ms": 0}
    elif plan == "off":
        # 开关关掉了：明确标出来（上层据此不把"没画面证据"当成"没变化"）。
        obs["visOff"] = True
    elif plan == "skip-action":
        # 这个动作本来就不拍（move / focus_dsh）—— 与"关了"是两回事，分开标。
        obs["visSkip"] = str(a.get("action") or "")
    if obs:
        out["obs"] = obs
    px, py = pyautogui.position()
    out["screen"] = {"width": pyautogui.size().width, "height": pyautogui.size().height}
    out["mouse"] = {"x": px, "y": py}
    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
