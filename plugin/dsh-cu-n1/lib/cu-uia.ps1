# cu-uia.ps1 — UIA 枚举的**共用实现**（被 cu-shot.ps1 与 cu-uia-serve.ps1 点源加载）
#
# 为什么要单独一个文件：枚举逻辑原来只有 cu-shot.ps1 一份。加了常驻服务之后
# 若各写一份，两边会慢慢走偏（尤其"两个上限"和"-Find 在扫描之后过滤"这类细节）。
# 点源加载（. "cu-uia.ps1"）只定义函数、不执行任何东西，两边共用同一份实现。
#
# !!! MUST stay UTF-8 WITH BOM !!! 与 cu-shot.ps1 同因：Windows PowerShell 5.1 把
#     无 BOM 的 .ps1 按系统 ANSI 读，GBK 解码会吞掉部分中文注释后的换行，把下一行
#     代码并进注释 —— 曾因此让前台窗口枚举**静默降级为整个桌面**（见 ROADMAP-VERIFY §D6）。
#     本文件同理：无 BOM ⇒ 代码可能被吞。
#
# 调用约定：先 Init-CuUia（Add-Type，一次即可），再 Invoke-CuUiaEnumeration（每次查询）。

# ── 一次性的类型加载（常驻进程只在启动时做一次；一次性进程每次都要做）──────
function Init-CuUia {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    Add-Type -AssemblyName System.Windows.Forms
    # System.Windows.Point 在 WindowsBase 里；FromPoint（点命中测试）要用它。
    # 不显式加载时偶尔能蹭到（UIAutomationClient 的依赖），但不该靠蹭。
    Add-Type -AssemblyName WindowsBase
    # W1：四个 P/Invoke 类合并成**一次** Add-Type 编译。旧写法 4 次 -MemberDefinition
    # 会各起一遍 csc（实测 725ms）；合并后一次 169ms，行为/签名逐字不变。
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
namespace Native {
    public class Dpi {
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    }
    public class Fg {
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    }
    public class Tb {
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);
    }
    public class Win {
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    }
    public class Proc {
        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageNameW(IntPtr h, uint flags, StringBuilder sb, ref uint size);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
    }
    // 2026-12-05（任务单 C）：点命中/遮挡判定要用的 Win32 窗口查询。
    // 全部合并在同一次 Add-Type 里（不新增冷启动次数）。
    public class Z {
        [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
        [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint ga);
        [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
        [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }
    }
}
'@
    # DPI 感知必须在**读任何坐标之前**设好，否则报的是逻辑像素、与 cu_act 的物理像素对不上
    [Native.Dpi]::SetProcessDPIAware() | Out-Null
}

# ── 按屏幕坐标取元素（2026-10-22 新增）─────────────────────────────────────
# 干什么：裸坐标点了一下，告诉模型"你点到的到底是什么东西"。
#
# 为什么不用枚举：枚举是"把整棵树的子孙走一遍再按名字找"，而这里只想知道**一个点**
#   底下是谁 —— UIA 的 FromPoint 是点命中测试，直接问系统，实测几毫秒。
#   对实测占 33.8% 的裸坐标点击来说，这是唯一能拿到元素身份的免费路径。
#
# 取不到就返回 $null，**不抛**：锁屏、沙箱、桌面切换的瞬间、以及 UIA 不可用的环境
#   都可能取不到 —— 那不是错误，是"这条信息这次没有"。
function Get-CuUiaAtPoint {
    param(
        [Parameter(Mandatory = $true)][int]$X,
        [Parameter(Mandatory = $true)][int]$Y
    )
    # ⚠️ FromPoint 在"受限令牌 / 沙箱窗口站 / 锁屏"下会**直接抛** Win32Exception
    #    （实测报错：Access is denied），不是返回 $null。不接住的话，一次普通点击
    #    就会把 cu_act 打成红色的工具错误 —— 而那本该只是"这条信息这次没有"。
    try {
        $pt = [System.Windows.Point]::new([double]$X, [double]$Y)
        $el = [System.Windows.Automation.AutomationElement]::FromPoint($pt)
        if ($null -eq $el) { return $null }
        $c = $el.Current
        # 2026-12-05（任务单 A）：点命中测试不只回名字 —— 还要回「能不能用」。
        #   enabled=false 是"点了不会有反应"的硬证据；offscreen/rect 用来判断
        #   "这个点底下到底是不是这块控件"（和枚举产物的 ux 矩形交叉核对）。
        $rectArr = @(0, 0, 0, 0)
        try {
            $br = $c.BoundingRectangle
            if (-not [Double]::IsInfinity($br.X) -and -not [Double]::IsInfinity($br.Y)) {
                $rectArr = @([int]$br.X, [int]$br.Y, [int]$br.Width, [int]$br.Height)
            }
        } catch { }
        return [ordered]@{
            name  = "$($c.Name)"
            type  = ("$($c.ControlType.ProgrammaticName)" -replace '^ControlType\.', '')
            class = "$($c.ClassName)"
            x     = $X
            y     = $Y
            enabled = [bool]$c.IsEnabled
            offscreen = [bool]$c.IsOffscreen
            rect = $rectArr
        }
    } catch {
        return $null
    }
}

# ══════════════════════════════════════════════════════════════════════════
# 2026-12-05（任务单 C）：窗口层级 / 同窗口浮层判定
#
# 回答两个问题（只读，不发输入）：
#   1. 这个屏幕点最上面的**顶层窗口**是不是本次枚举的目标窗口？
#      不是 ⇒ 目标被另一个窗口盖住（WindowFromPoint + GetAncestor(GA_ROOT)）。
#   2. 如果顶层窗口对得上，这个点最上面的**子窗口**是不是矩形落点那个元素？
#      不是、且两者互不为祖先 ⇒ 目标被同窗口的另一个控件/浮层盖住。
#      另外用 UIA FromPoint 做第二路交叉核对（Chromium 没有子窗口句柄可对）。
#
# ⚠️ 已知盲区（必须如实写）：自绘 / 无独立 HWND / 透明 / UIA peer 不暴露的
#    浮层，这两路都可能拿不到证据 ⇒ 返回 "unknown"，绝不猜。
# ══════════════════════════════════════════════════════════════════════════

function Get-CuWinBrief64([int64]$Hwnd) {
    if ($Hwnd -le 0) { return $null }
    try {
        $h = [IntPtr][int64]$Hwnd
        $cls = New-Object System.Text.StringBuilder 256
        $txt = New-Object System.Text.StringBuilder 512
        [void][Native.Z]::GetClassName($h, $cls, 256)
        [void][Native.Z]::GetWindowText($h, $txt, 512)
        $r = [Native.Z+RECT]::new()
        [void][Native.Z]::GetWindowRect($h, [ref]$r)
        return [ordered]@{
            hwnd  = [int64]$Hwnd
            class = "$($cls.ToString())"
            title = "$($txt.ToString())"
            rect  = @([int]$r.L, [int]$r.T, [int]($r.R - $r.L), [int]($r.B - $r.T))
        }
    } catch {
        return [ordered]@{ hwnd = [int64]$Hwnd; class = ""; title = ""; rect = @(0, 0, 0, 0) }
    }
}

# child 是不是 ancestor 的后代（含相等）。GA_PARENT = 1。
function Test-CuAncestor([int64]$Child, [int64]$Ancestor) {
    if ($Child -le 0 -or $Ancestor -le 0) { return $false }
    try {
        $h = [IntPtr][int64]$Child
        $a = [IntPtr][int64]$Ancestor
        for ($i = 0; $i -lt 16; $i++) {
            if ($h -eq [IntPtr]::Zero) { return $false }
            if ($h -eq $a) { return $true }
            $h = [Native.Z]::GetAncestor($h, 1)
        }
    } catch { }
    return $false
}

# hwnd 的 owner 链里有没有 target（菜单/下拉这类"被拥有但不激活"的窗口）。
function Get-CuOwnerChainHas([int64]$Hwnd, [int64]$Target) {
    if ($Hwnd -le 0 -or $Target -le 0) { return $false }
    try {
        $h = [IntPtr][int64]$Hwnd
        $t = [IntPtr][int64]$Target
        for ($i = 0; $i -lt 8; $i++) {
            if ($h -eq [IntPtr]::Zero) { return $false }
            if ($h -eq $t) { return $true }
            $h = [Native.Z]::GetWindow($h, 4)  # GW_OWNER = 4
        }
    } catch { }
    return $false
}

# UIA 元素的 runtime id → 字符串（比较用；取不到返回 ""）。
function Get-CuUiaRid($El) {
    if ($null -eq $El) { return "" }
    try { return (@($El.GetRuntimeId()) -join ",") } catch { return "" }
}

# 从 El 往上找 Parent，最多 Max 层；返回数组（含 El 自己）。
function Get-CuUiaChain($El, [int]$Max = 4) {
    $out = New-Object System.Collections.ArrayList
    if ($null -eq $El) { return @() }
    [void]$out.Add($El)
    $cur = $El
    for ($i = 0; $i -lt $Max; $i++) {
        try { $cur = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($cur) } catch { $cur = $null }
        if ($null -eq $cur) { break }
        try { if ($cur -eq [System.Windows.Automation.AutomationElement]::RootElement) { break } } catch { }
        [void]$out.Add($cur)
    }
    return @($out)
}

<#
.SYNOPSIS
  点命中探针：这次枚举的窗口、这个点最上面的顶层窗口/子窗口、UIA FromPoint，
  三路交叉之后给出 coverKind（window / overlay / none / unknown）。
  调用方：Invoke-CuUiaEnumeration（同一个请求里算，不额外 IPC）。
#>
function Get-CuPointProbe {
    param(
        $Elements,
        $Ux,
        $ElementRefs,
        [int64]$HostHwnd,
        [int]$X,
        [int]$Y,
        [bool]$EnableZ = $true
    )
    $out = [ordered]@{
        x = $X; y = $Y; hostHwnd = [int64]$HostHwnd
        hitI = 0; hitNative = [int64]0
        wfp = [int64]0; wfpRoot = [int64]0
        hostIsTop = $null; sameWindowFamily = $false
        coverKind = "unknown"; coverHow = ""; coverBy = $null
        fromPoint = $null; atPoint = $null; fpRel = "unknown"
    }
    if (-not $EnableZ) {
        # z 序关了：仍然算 hitI（事件订阅要用命中元素），但不做 WindowFromPoint/FromPoint
    }
    # ① 矩形落点：与 JS hitAt 同规则（面积最小；同面积取 i 大）
    $hitI = 0
    $hitArea = [double]::MaxValue
    foreach ($row in @($Ux)) {
        if ($null -eq $row -or @($row).Count -lt 5) { continue }
        $l = [int]$row[1]; $t = [int]$row[2]; $w = [int]$row[3]; $h = [int]$row[4]
        if ($w -le 0 -or $h -le 0) { continue }
        if ($X -ge $l -and $Y -ge $t -and $X -lt ($l + $w) -and $Y -lt ($t + $h)) {
            $area = [double]$w * [double]$h
            $i = [int]$row[0]
            if ($area -lt $hitArea -or ($area -eq $hitArea -and $i -gt $hitI)) {
                $hitArea = $area; $hitI = $i
            }
        }
    }
    $out.hitI = $hitI
    $hitRef = $null
    if ($hitI -gt 0 -and $null -ne $ElementRefs -and $hitI -le @($ElementRefs).Count) {
        $hitRef = @($ElementRefs)[$hitI - 1]
        try { $out.hitNative = Get-CuHwnd64 $hitRef.Current.NativeWindowHandle } catch { $out.hitNative = [int64]0 }
    }
    if (-not $EnableZ) { $out.coverKind = "off"; return $out }

    # ② Win32：这个点最上面的窗口（WindowFromPoint 返回最深的子窗口）
    $pt = [Native.Z+POINT]::new()
    $pt.X = $X; $pt.Y = $Y
    try { $wfp = [int64][Native.Z]::WindowFromPoint($pt) } catch { $wfp = [int64]0 }
    $out.wfp = $wfp
    if ($wfp -gt 0) {
        try { $out.wfpRoot = [int64][Native.Z]::GetAncestor([IntPtr][int64]$wfp, 2) } catch { $out.wfpRoot = [int64]0 }
    }

    # ③ 顶层窗口比对：目标窗口还在不在最上面
    if ($HostHwnd -gt 0 -and $out.wfpRoot -gt 0) {
        if ($out.wfpRoot -eq $HostHwnd) {
            $out.hostIsTop = $true
        } elseif (Get-CuOwnerChainHas $out.wfpRoot $HostHwnd) {
            $out.hostIsTop = $true; $out.sameWindowFamily = $true
        } else {
            $out.hostIsTop = $false
            $out.coverKind = "window"
            $out.coverHow = "win32-root"
            $out.coverBy = Get-CuWinBrief64 $out.wfpRoot
        }
    }

    # ④ UIA FromPoint（和 Win32 独立的一路；Chromium 只有这一路可用）
    $fp = $null
    try {
        $fp = [System.Windows.Automation.AutomationElement]::FromPoint([System.Windows.Point]::new([double]$X, [double]$Y))
    } catch { $fp = $null }
    if ($null -ne $fp) {
        try {
            $c = $fp.Current
            $rectArr = @(0, 0, 0, 0)
            try {
                $br = $c.BoundingRectangle
                if (-not [Double]::IsInfinity($br.X) -and -not [Double]::IsInfinity($br.Y)) {
                    $rectArr = @([int]$br.X, [int]$br.Y, [int]$br.Width, [int]$br.Height)
                }
            } catch { }
            $ctype = ("$($c.ControlType.ProgrammaticName)" -replace '^ControlType\.', '')
            $out.fromPoint = [ordered]@{
                name   = "$($c.Name)"
                type   = $ctype
                class  = "$($c.ClassName)"
                native = (Get-CuHwnd64 $c.NativeWindowHandle)
                rect   = $rectArr
                rid    = (Get-CuUiaRid $fp)
            }
            # atPoint 沿用任务单 A 的形状（enabled/offscreen/rect），老调用方不用改
            $out.atPoint = [ordered]@{
                name = "$($c.Name)"; type = $ctype; class = "$($c.ClassName)"
                x = $X; y = $Y
                enabled = [bool]$c.IsEnabled; offscreen = [bool]$c.IsOffscreen
                rect = $rectArr
            }
        } catch { }
    }

    # ⑤ FromPoint 与矩形落点的关系（same / descendant / ancestor / unrelated）
    $rel = "unknown"
    if ($null -ne $fp -and $null -ne $hitRef) {
        $fpRid = Get-CuUiaRid $fp
        $hitRid = Get-CuUiaRid $hitRef
        if ($fpRid -ne "" -and $fpRid -eq $hitRid) {
            $rel = "same"
        } elseif ($fpRid -ne "" -and $hitRid -ne "") {
            $chain = Get-CuUiaChain -El $fp -Max 12
            foreach ($p in $chain) {
                if ((Get-CuUiaRid $p) -eq $hitRid) { $rel = "descendant"; break }
            }
            if ($rel -eq "unknown") {
                $chain2 = Get-CuUiaChain -El $hitRef -Max 12
                foreach ($p in $chain2) {
                    if ((Get-CuUiaRid $p) -eq $fpRid) { $rel = "ancestor"; break }
                }
            }
            if ($rel -eq "unknown") { $rel = "unrelated" }
        }
    }
    $out.fpRel = $rel

    # ⑥ 同窗口浮层：顶层对得上，但点底下的子窗口不是落点元素
    if ($out.hostIsTop -eq $true) {
        $covered = $false
        if ($hitI -gt 0 -and $out.hitNative -gt 0 -and $wfp -gt 0 -and $wfp -ne $out.hitNative) {
            $anc1 = Test-CuAncestor $wfp $out.hitNative   # 点在元素的父窗口上（透明/未命中）
            $anc2 = Test-CuAncestor $out.hitNative $wfp   # 点在元素的子窗口上（正常）
            if (-not $anc1 -and -not $anc2) {
                $covered = $true; $out.coverHow = "win32-child"; $out.coverBy = Get-CuWinBrief64 $wfp
            } elseif ($anc1) {
                $out.coverKind = "unknown"; $out.coverHow = "parent-at-point"
            }
        } elseif ($hitI -gt 0 -and $out.hitNative -eq 0 -and $rel -eq "unrelated") {
            # 无原生句柄的元素（Chromium 内容）：只能信 UIA 的点命中
            $covered = $true; $out.coverHow = "uia-frompoint"; $out.coverBy = $out.fromPoint
        }
        if ($covered) { $out.coverKind = "overlay" }
    }

    # ⑦ 没有覆盖证据时：有落点 = none；没落点 = unknown（不谎报空白）
    if ($out.coverKind -eq "unknown" -and $out.coverHow -eq "" -and $out.hostIsTop -ne $false) {
        if ($hitI -gt 0) { $out.coverKind = "none" }
    }
    return $out
}

# ══════════════════════════════════════════════════════════════════════════
# 2026-12-05（任务单 C）：UIA 事件订阅（默认关；CU_UIA_EVENTS=1 才开）
#
# 为什么用 C# 静态 handler：UIA 的回调在 UIA 自己的线程上触发，PowerShell
#   scriptblock 在那个线程没有 runspace（实测会卡死，见 evidence\c-probe\
#   probe-events.ps1）。C# handler 只做一件事：把事件塞进 ConcurrentQueue。
#
# 事件覆盖（实测，见 evidence\c-probe\FINDINGS.md）：
#   · SelectionItem_ElementSelected：能收到；
#   · ToggleStateChanged：用 AddAutomationEventHandler 会 NRE，改用
#     AddAutomationPropertyChangedEventHandler(ToggleStateProperty) 能收到；
#   · InvokePattern.Invoked：注册能成功，但 Invoke() 程序化调用不一定上报。
#   ⇒ 没收到事件 ≠ 没生效；回执必须按"事件没覆盖"写。
# ══════════════════════════════════════════════════════════════════════════

$script:CuUiaEventSrc = @'
using System;
using System.Collections.Concurrent;
using System.Windows.Automation;
public static class CuUiaEventSink {
    public static readonly ConcurrentQueue<string> Q = new ConcurrentQueue<string>();
    public static AutomationEventHandler MakeInvoked(int depth) {
        return new AutomationEventHandler((s, e) => Enq(s, e, depth, "invoked"));
    }
    public static AutomationEventHandler MakeSelected(int depth) {
        return new AutomationEventHandler((s, e) => Enq(s, e, depth, "selected"));
    }
    public static AutomationPropertyChangedEventHandler MakeToggle(int depth) {
        return new AutomationPropertyChangedEventHandler((s, e) => EnqProp(s, e, depth));
    }
    private static void Enq(object sender, AutomationEventArgs e, int depth, string kind) {
        try {
            var el = sender as AutomationElement;
            string name = "", type = "", native = "", rid = "", eid = "";
            try { name = el.Current.Name; } catch { }
            try { type = el.Current.ControlType.ProgrammaticName; } catch { }
            try { native = el.Current.NativeWindowHandle.ToString(); } catch { }
            try { int[] r = el.GetRuntimeId(); rid = r == null ? "" : string.Join(",", r); } catch { }
            try { eid = e.EventId.ProgrammaticName; } catch { }
            Q.Enqueue(kind + "\u0001" + eid + "\u0001" + name + "\u0001" + type + "\u0001" + native + "\u0001" + rid + "\u0001" + depth + "\u0001" + DateTime.UtcNow.Ticks);
        } catch { }
    }
    private static void EnqProp(object sender, AutomationPropertyChangedEventArgs e, int depth) {
        try {
            var el = sender as AutomationElement;
            string name = "", type = "", native = "", rid = "", eid = "", oldv = "", newv = "";
            try { name = el.Current.Name; } catch { }
            try { type = el.Current.ControlType.ProgrammaticName; } catch { }
            try { native = el.Current.NativeWindowHandle.ToString(); } catch { }
            try { int[] r = el.GetRuntimeId(); rid = r == null ? "" : string.Join(",", r); } catch { }
            try { oldv = e.OldValue == null ? "" : e.OldValue.ToString(); } catch { }
            try { newv = e.NewValue == null ? "" : e.NewValue.ToString(); } catch { }
            try { eid = e.Property.ProgrammaticName; } catch { }
            Q.Enqueue("toggle" + "\u0001" + eid + "\u0001" + name + "\u0001" + type + "\u0001" + native + "\u0001" + rid + "\u0001" + depth + "\u0001" + DateTime.UtcNow.Ticks + "\u0001" + oldv + "\u0001" + newv);
        } catch { }
    }
    public static void Drain(System.Collections.ArrayList list) {
        string s;
        while (Q.TryDequeue(out s)) { list.Add(s); }
    }
}
'@

# 常驻进程里跨请求保留的 watch 状态（没有 watch 时是 $null）。
$script:CuUiaWatch = $null

function Initialize-CuUiaEventSink {
    if ($null -ne ('CuUiaEventSink' -as [type])) { return }
    $refs = @(
        [System.Windows.Automation.AutomationElement].Assembly.Location,
        [System.Windows.Automation.AutomationEventArgs].Assembly.Location
    ) | Select-Object -Unique
    Add-Type -TypeDefinition $script:CuUiaEventSrc -ReferencedAssemblies $refs
}

<#
.SYNOPSIS
  在命中元素 + 最多 MaxParents 层父级上订阅三类事件。
  只订阅 TreeScope.Element：只要自己/父级的事件，不把整窗事件都算成"目标响应"。
#>
function Start-CuUiaWatch {
    param(
        $ElementRefs,
        [int]$HitI,
        [int]$MaxParents = 3
    )
    Stop-CuUiaWatch | Out-Null
    try { Initialize-CuUiaEventSink } catch {
        return [ordered]@{ ok = $false; error = "sink-compile: $($_.Exception.Message)" }
    }
    $refs = @($ElementRefs)
    if ($HitI -le 0 -or $HitI -gt $refs.Count) { return [ordered]@{ ok = $false; error = "bad-hit-index" } }
    $hitEl = $refs[$HitI - 1]
    $chain = @(Get-CuUiaChain -El $hitEl -Max $MaxParents)
    $subs = New-Object System.Collections.ArrayList
    $errors = New-Object System.Collections.ArrayList
    $target = $null
    $depth = 0
    foreach ($el in $chain) {
        if ($null -eq $el) { continue }
        $info = $null
        try {
            $c = $el.Current
            $info = [ordered]@{
                name = "$($c.Name)"
                type = ("$($c.ControlType.ProgrammaticName)" -replace '^ControlType\.', '')
                native = (Get-CuHwnd64 $c.NativeWindowHandle)
                rid = (Get-CuUiaRid $el)
                depth = $depth
            }
        } catch {
            $info = [ordered]@{ name = ""; type = ""; native = [int64]0; rid = ""; depth = $depth }
        }
        if ($depth -eq 0) { $target = $info }
        try {
            $h = [CuUiaEventSink]::MakeInvoked($depth)
            [System.Windows.Automation.Automation]::AddAutomationEventHandler(
                [System.Windows.Automation.InvokePattern]::InvokedEvent, $el,
                [System.Windows.Automation.TreeScope]::Element, $h)
            [void]$subs.Add([ordered]@{ kind = "event"; el = $el; handler = $h })
        } catch { [void]$errors.Add("invoked@$depth`: $($_.Exception.Message)") }
        try {
            $h2 = [CuUiaEventSink]::MakeSelected($depth)
            [System.Windows.Automation.Automation]::AddAutomationEventHandler(
                [System.Windows.Automation.SelectionItemPattern]::ElementSelectedEvent, $el,
                [System.Windows.Automation.TreeScope]::Element, $h2)
            [void]$subs.Add([ordered]@{ kind = "event"; el = $el; handler = $h2 })
        } catch { [void]$errors.Add("selected@$depth`: $($_.Exception.Message)") }
        try {
            $h3 = [CuUiaEventSink]::MakeToggle($depth)
            [System.Windows.Automation.Automation]::AddAutomationPropertyChangedEventHandler(
                $el, [System.Windows.Automation.TreeScope]::Element, $h3,
                @([System.Windows.Automation.TogglePattern]::ToggleStateProperty))
            [void]$subs.Add([ordered]@{ kind = "prop"; el = $el; handler = $h3 })
        } catch { [void]$errors.Add("toggle@$depth`: $($_.Exception.Message)") }
        $depth++
    }
    if ($subs.Count -eq 0) {
        return [ordered]@{ ok = $false; error = "all-subscriptions-failed"; errors = @($errors); target = $target }
    }
    $script:CuUiaWatch = [ordered]@{
        active = $true; subs = $subs; target = $target; errors = @($errors); started = [DateTime]::UtcNow.Ticks
    }
    return [ordered]@{
        ok = $true; target = $target; subs = $subs.Count; parents = ($chain.Count - 1); errors = @($errors)
    }
}

function Stop-CuUiaWatch {
    $w = $script:CuUiaWatch
    if ($null -eq $w) { return }
    $script:CuUiaWatch = $null
    foreach ($s in @($w.subs)) {
        try {
            if ($s.kind -eq "prop") {
                [System.Windows.Automation.Automation]::RemoveAutomationPropertyChangedEventHandler($s.el, $s.handler)
            } else {
                [System.Windows.Automation.Automation]::RemoveAutomationEventHandler($s.el, $s.handler)
            }
        } catch { }
    }
}

<#
.SYNOPSIS
  等事件：最多 TimeoutMs；收到第一条就早返回；无论结果都注销 handler（防泄漏）。
#>
function Wait-CuUiaWatch {
    param([int]$TimeoutMs = 250)
    $w = $script:CuUiaWatch
    if ($null -eq $w -or $w.active -ne $true) {
        return [ordered]@{ ok = $true; active = $false; events = @(); waitedMs = 0; target = $null }
    }
    $t0 = [DateTime]::UtcNow
    $deadline = $t0.AddMilliseconds([Math]::Max(0, $TimeoutMs))
    $evts = New-Object System.Collections.ArrayList
    while ([DateTime]::UtcNow -lt $deadline) {
        try { [CuUiaEventSink]::Drain($evts) } catch { }
        if ($evts.Count -gt 0) { break }
        Start-Sleep -Milliseconds 15
    }
    try { [CuUiaEventSink]::Drain($evts) } catch { }
    $waited = [int]([DateTime]::UtcNow - $t0).TotalMilliseconds
    $target = $w.target
    Stop-CuUiaWatch
    return [ordered]@{ ok = $true; active = $true; events = @($evts); waitedMs = $waited; target = $target }
}

# ── 进程名（走 OpenProcess，不碰 UIA；窗口卡住也读得出）──────────────────
function Get-CuExeName([int]$procId) {
    if ($procId -le 0) { return "" }
    try {
        $h = [Native.Proc]::OpenProcess(0x1000, $false, [uint32]$procId)
        if ($h -eq [IntPtr]::Zero) { return "" }
        try {
            $sb = New-Object System.Text.StringBuilder 1024
            $sz = [uint32]1024
            if ([Native.Proc]::QueryFullProcessImageNameW($h, 0, $sb, [ref]$sz)) {
                return [System.IO.Path]::GetFileNameWithoutExtension($sb.ToString())
            }
        } finally {
            [void][Native.Proc]::CloseHandle($h)
        }
    } catch { }
    return ""
}

# ── 句柄统一成"无符号 32 位值"（任务单 09 · M8）────────────────────────────
# 为什么必须统一：同一个窗口句柄会从三个地方读到 ——
#   · UIA 元素 .Current.NativeWindowHandle：Int32（高位置 1 时是**负数**）
#   · GetForegroundWindow / FindWindow：IntPtr（ToInt64 是正的）
#   · cu-probe.py 的 int(hwnd)：正的
# 不归一化就会"明明是同一个窗口却对不上"。窗口句柄实际只用低 32 位。
function Get-CuHwnd64($Hwnd) {
    if ($null -eq $Hwnd) { return [int64]0 }
    $v = [int64]0
    try { $v = [int64]$Hwnd } catch {
        try { $v = [int64]$Hwnd.ToInt64() } catch { return [int64]0 }
    }
    if ($v -lt 0) { $v = $v + [int64]4294967296 }
    return $v
}

# ── 记录一个"这次没查"的顶层窗口（名字 / 进程号 / 句柄 / 进程名 / 原因）─────
# ★ 为什么参数是**预先取好的** $Info、而不是传进来一个 UIA 元素：
#   跳过发生时，那个窗口很可能正是卡住的那个；再去读它的 .Current 会把"跳过"
#   变成"再卡一次"。名字和进程号在枚举开始前就取好了（见 block-B）。
# ★ 进程名走 OpenProcess + QueryFullProcessImageNameW：不碰 UIA，窗口卡住也读得出；
#   取不到就留空，不影响任何结果。
function Get-CuSkippedWindow {
    param($Info, [string]$Why = "")
    $procId = 0
    $nm = ""
    $hw = [int64]0
    if ($null -ne $Info) {
        $procId = [int]$Info.pid
        $nm = "$($Info.name)"
        $hw = Get-CuHwnd64 $Info.hwnd
    }
    $exe = Get-CuExeName $procId
    return [ordered]@{
        name = $nm
        pid  = $procId
        hwnd = $hw
        exe  = $exe
        why  = $Why
    }
}

# ── 解析"已知会卡"的窗口清单（任务单 09 · M8）─────────────────────────────
# 输入：-SkipWindows（JSON 数组 [{hwnd,pid,name}]）/ -SkipPids（逗号分隔的旧口径）
# 输出：@{ WinMap = hwnd->记录; LegacyPids = 只对"没有窗口级记录"的 pid 生效的集合 }
# 为什么单独抽出来：解析/降级规则是纯逻辑，可以脱离 UIA 单测（见 test/bug-window-identity）。
function Get-CuSkipSpec([string]$SkipWindows, [string]$SkipPids) {
    $winMap = @{}
    $winPids = @{}
    if ("$SkipWindows".Trim() -ne "") {
        try {
            $parsed = "$SkipWindows" | ConvertFrom-Json
            foreach ($sw in @($parsed)) {
                if ($null -eq $sw) { continue }
                $h = Get-CuHwnd64 $sw.hwnd
                if ($h -eq 0) { continue }
                $winMap[[int64]$h] = [ordered]@{ hwnd = $h; pid = [int]($sw.pid); name = "$($sw.name)" }
                $sp = [int]($sw.pid)
                if ($sp -gt 0) { $winPids[$sp] = $true }
            }
        } catch { $winMap = @{}; $winPids = @{} }
    }
    $pidSet = @{}
    foreach ($sp in "$SkipPids".Split(",")) {
        $spTrim = $sp.Trim()
        if ($spTrim -match '^[0-9]+$') { $pidSet[[int]$spTrim] = $true }
    }
    # 旧式 pid 兜底只对"没有窗口级记录"的 pid 生效 —— 否则健康窗口又会被整组跳。
    $legacy = @{}
    foreach ($k in @($pidSet.Keys)) {
        if (-not $winPids.ContainsKey([int]$k)) { $legacy[[int]$k] = $true }
    }
    return [ordered]@{ WinMap = $winMap; LegacyPids = $legacy }
}

# ── 跳过判定（窗口级；任务单 09 · M8）────────────────────────────────────
# 为什么写成**纯函数**：判定规则不碰 UIA，可以在 dot-source 本文件后直接单测 ——
#   合成后端只能模拟协议，真正"跳过谁"的规则还得由真实 PowerShell 代码来守。
# 规则（与 index.js 的 badWindowSpec 一一对应）：
#   · 有窗口级记录（hwnd + pid + 标题）⇒ 句柄 + 进程号对上，且标题作二次确认：
#       两边都读到了标题却不一致 ⇒ **不跳**（句柄可能已被系统复用给别的窗口）
#       任一边标题为空 ⇒ 视为"读不到标题"，只用 句柄 + 进程号
#   · 只有旧式 pid 记录（没有句柄）⇒ 退回整进程跳过（兼容旧调用方/老后端）
function Test-CuWindowSkipped {
    param($Info, $SkipWinMap, $LegacyPids)
    if ($null -eq $Info) { return $false }
    $h = Get-CuHwnd64 $Info.hwnd
    if ($h -ne 0 -and $null -ne $SkipWinMap -and $SkipWinMap.ContainsKey([int64]$h)) {
        $sw = $SkipWinMap[[int64]$h]
        $swPid = [int]($sw.pid)
        $inPid = [int]($Info.pid)
        if ($swPid -eq 0 -or $swPid -eq $inPid) {
            $a = "$($sw.name)"
            $b = "$($Info.name)"
            if ($a -eq "" -or $b -eq "" -or $a -eq $b) { return $true }
        }
        return $false
    }
    if ($null -ne $LegacyPids -and $LegacyPids.ContainsKey([int]($Info.pid))) { return $true }
    return $false
}

# ── 名字归一化 / 相近判定 / 相近候选挑选（任务单 08b · M12）──────────────────
# 为什么放在这里：以前 -Find 0 匹配时，采集循环只把**扫描顺序前 12 个名字**
#   放进 sampleNames（`$sampleNames.Count -lt 12`）—— 第 13 个及以后出现的
#   相近名永远进不了 Node 的比较，于是"关键词不对"被误报成"确实没有"。
#   现在改成扫描全程收集名字，扫描结束后用下面这几个**纯函数**挑相近候选；
#   纯函数不碰 UIA，可以在真 PowerShell 里脱离界面单测（见 test/task08b-near-name）。
#
# ⚠️ 必须与 JS 侧语义逐一对应，否则会出现"PS 说相近、JS 复核不认"的漂移：
#   · JS 归一化：lib/cu-memory.js 的 normName —— 小写、去掉 空白/-/_/·/•/./全角空格、
#     去掉括号 （）()[]【】
#   · JS 相近判定：lib/index.js 的 namesAreNear —— 互相包含，或公共前缀 >= 2 字符
#   （PS 只负责"挑候选"，JS 拿到 nearNames 后仍会再用 namesAreNear 复核一遍。）
function Get-CuNameKey([string]$Name) {
    $s = "$Name".ToLowerInvariant()
    # 单引号里是 .NET 正则：\s 已包含全角空格，仍显式写 \u3000 与 JS 列表对齐
    $s = [regex]::Replace($s, '[\s\-_\u00b7\u2022.\u3000]', '')
    return [regex]::Replace($s, '[（）()\[\]【】]', '')
}

# 两个名字"像不像"：归一化后互相包含，或公共前缀 >= 2 个字符（UTF-16 码元）。
function Test-CuNameNear([string]$A, [string]$B) {
    $x = Get-CuNameKey $A
    $y = Get-CuNameKey $B
    if ($x -eq '' -or $y -eq '') { return $false }
    if ($x.Contains($y) -or $y.Contains($x)) { return $true }
    $n = 0
    $lim = [Math]::Min($x.Length, $y.Length)
    while ($n -lt $lim -and $x[$n] -eq $y[$n]) { $n++ }
    return ($n -ge 2)
}

# 从一份**完整的名字清单**里挑出与 -Find 相近的候选。
# 参数：
#   -Names  池子里的全部名字（调用方保证是扫描全程收集的，不是前 12 个）
#   -Find   模型给的关键词
#   -Max    最多回传几条（<=0 = 不限）；超上限时 truncated=$true（T2：有界但不说死）
# 返回：@{ names = <候选>; truncated = <是否被上限截掉>; total = <相近命中总数> }
#   ※ 截断的是**候选回传**，不是扫描：候选超上限时 names 非空，JS 仍能判 no-match；
#     truncated 供 JS 在"复核后一条都不认"时别无声判 not-exist（见 buildFromJson）。
function Get-CuNearNames {
    param(
        [AllowNull()][string[]]$Names = @(),
        [string]$Find = "",
        [int]$Max = 50
    )
    if ("$Find" -eq '') { return [ordered]@{ names = @(); truncated = $false; total = 0 } }
    $out = New-Object System.Collections.ArrayList
    $total = 0
    $list = @($Names)
    foreach ($n in $list) {
        if ($null -eq $n) { continue }
        if (-not (Test-CuNameNear "$n" "$Find")) { continue }
        $total++
        if ($Max -gt 0 -and $out.Count -ge $Max) { continue }
        [void]$out.Add("$n")
    }
    return [ordered]@{ names = @($out); truncated = ($total -gt $out.Count); total = $total }
}

# ── 枚举一次，结果写进 $ElementsPath（UTF-8 无 BOM），返回元信息 hashtable ──
# 参数与 cu-shot.ps1 的命令行参数一一对应。
function Invoke-CuUiaEnumeration {
    param(
        [Parameter(Mandatory = $true)][string]$ElementsPath,
        [string]$Scope = "foreground",
        [string]$Find = "",
        # desktop 专用：整次枚举的墙钟预算（毫秒；0 = 不限）。foreground / taskbar 不看它。
        [int]$BudgetMs = 0,
        # desktop 专用：单个窗口的墙钟预算（毫秒；0 = 不限）。超了就放弃这个窗口。
        [int]$WindowBudgetMs = 3000,
        # 进度落盘：每个窗口开始枚举前追加一行 JSON（pid/name/hwnd/exe）。
        # Node 侧超时杀进程后靠最后一行说出"卡在哪个窗口的什么进程"。
        [string]$ProgressPath = "",
        # 已知会卡的**窗口**（任务单 09 · M8；JSON 数组，每项 { hwnd, pid, name }）。
        # 跳过以窗口为单位，不再按进程整组跳 —— 同一进程的其他健康窗口照常查。
        [string]$SkipWindows = "",
        # 旧口径：已知会卡的窗口**进程号**（逗号分隔），没有句柄时兜底用。
        # 只在"这个 pid 没有任何窗口级记录"时生效（否则健康窗口又会被整组跳）。
        [string]$SkipPids = "",
        # ── 2026-12-01 UIA loop（"网页正文不可见"）────────────────────────────
        # 网页正文几乎全是 ControlType.Text，旧实现把 Text 排除在白名单外 + 把
        # IsOffscreen 的元素直接 continue，于是 find_text/expect 在网页上永远 0 命中。
        #   · OffscreenMode="mark"（默认）：offscreen 元素保留并标记；"drop" = 旧行为。
        #     只在带 -Find 时放行（没 -Find 的 som/扫描清单必须保持旧行为，否则一个页面
        #     能把元素清单从 ~95 涨到 457+）。
        #   · TextQuota：Text 节点单独的输出配额（不设限会让"的/了"这类单字把 60 条吃满）。
        [string]$OffscreenMode = "mark",
        [int]$TextQuota = 20,
        # 只枚举指定的这一个顶层窗口（0 = 不启用）。给测试/后续"按窗口定位"留的口子，
        # 不改变任何现有调用方的行为（Node 侧不传就是 0）。
        [int64]$WindowHwnd = 0,
        # desktop + -Find 命中后要不要停止扫后面的窗口（2026-12-01）：
        #   · "clickable"（默认）：只收到**有屏幕坐标的命中**才停 —— cu_act 按名字点击
        #     要的是能点的目标，只有正文命中（视口外、无坐标）不算数；
        #   · "any"：任意命中就停 —— cu_probe find / expect 只要"存在"这个事实，越快越好；
        #   · "none"：从不提前停（对照实验用）。
        # 为什么要停：desktop 上后面的窗口可能把 FindAll 卡死（实测 WorkBuddy 单次
        # 阻塞 40+ 秒，产品 9s 硬超时被整个吃掉，已经命中的结果也回不去）。
        [string]$StopOnMatch = "clickable",
        # ★ P3 · M17：只给测试/负对照用的退化模拟（默认关，产品路径不传）。
        [switch]$DegradeForTest,
        # 2026-12-05（任务单 C）：点命中/浮层探针。-PointX/-PointY 都给了才跑。
        #   WatchEvents：同一次请求里订阅命中元素的事件（默认关，由调用方决定）。
        #   NoZOrder：负对照/排查用，关掉窗口层级判定。
        [int]$PointX = -2147483648,
        [int]$PointY = -2147483648,
        [switch]$WatchEvents,
        [int]$WatchParents = 3,
        [switch]$NoZOrder
    )

    $scope = "$Scope".ToLower()
    if ($WindowHwnd -gt 0) { $scope = "window" }
    $hasPoint = ($PointX -ne -2147483648 -and $PointY -ne -2147483648)
    if (@("foreground", "taskbar", "desktop", "window") -notcontains $scope) {
        throw "cu-shot.ps1: -Scope 必须是 foreground / taskbar / desktop / window，收到 '$Scope'"
    }
    if ($scope -eq "window" -and $WindowHwnd -le 0) {
        throw "cu-shot.ps1: -Scope window 需要同时给 -WindowHwnd <顶层窗口句柄>"
    }

    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $meta = [ordered]@{
        width  = $bounds.Width
        height = $bounds.Height
    }

    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $fgHwnd = [Native.Fg]::GetForegroundWindow()

    $isDesktop = ($scope -eq "desktop")

    # Top-level window titles so the model knows what is open.
    # ★ 2026-11-24（BUG-006）：同一批窗口的**元素引用**要多留一份 —— desktop 现在
    #   改成一个窗口一个窗口地枚举子树，用的就是这里已经筛过（可见、坐标有效）的清单，
    #   不再对根元素查第二次。
    $windows = @()
    $topEls = @()
    $topInfo = @()
    $tops = $root.FindAll(
        [System.Windows.Automation.TreeScope]::Children,
        [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($w in $tops) {
        if ($w.Current.IsOffscreen) { continue }
        $r = $w.Current.BoundingRectangle
        if ([Double]::IsInfinity($r.X) -or [Double]::IsInfinity($r.Y) -or $r.Width -le 0) { continue }
        $windows += ,@($w.Current.Name, [int]$r.X, [int]$r.Y)
        $topEls += ,$w
        # 名字/进程号**先取好**：真到"跳过这个窗口"的时候再读它，可能正好读的是卡住的那个。
        # hwnd 也先记下来（任务单 06 · BUG-003）：foreground/taskbar 的根窗口要按 hwnd 回查名字。
        $topInfo += ,[ordered]@{ name = "$($w.Current.Name)"; pid = [int]$w.Current.ProcessId; hwnd = (Get-CuHwnd64 $w.Current.NativeWindowHandle) }
    }

    # ── 枚举范围 -Scope ────────────────────────────────────────────────────
    # foreground(默认): 前台窗口 ｜ taskbar: 任务栏 ｜ desktop: 整个桌面
    # ★ 为什么需要 taskbar：编码 bug 修好后，前台是应用窗口时枚举的就是那个窗口 ——
    #   于是"点任务栏图标"反而找不到（前台往往正是 dsh 自己）。taskbar 补这个缺口。
    $host_el = $null
    $scopeDesc = ""
    # ★ P3 · M17：foreground / taskbar 取不到根窗口时会"退化为桌面根"。
    #   老代码只改了 scopeDesc 的文案，枚举**仍走单根全树**那条路：没有整次预算、
    #   没有单窗口预算、没有按窗口跳过 —— 一个卡死的窗口就能把这次调用拖到 Node 侧
    #   硬超时，而且"没查哪些窗口"一笔账都没有。现在把退化路径显式标出来，
    #   后面的枚举单位/预算/跳过全部按 desktop 处理（$effDesktop）。
    $degraded = $false
    # ⚠️ FromHandle(0) **会抛异常**（"hwnd cannot be IntPtr.Zero or null."），不是返回 null。
    #    前台窗口句柄为 0 是**正常情况**（焦点在桌面、或正在切换窗口的瞬间），
    #    实测踩到过：那一刻整个枚举直接失败（find_text 报"枚举后端失败 exit=1"）。
    #    所以每个 FromHandle 都必须包 try/catch，取不到就退化为桌面根。
    if ($scope -eq "taskbar") {
        $tbHwnd = [Native.Tb]::FindWindow("Shell_TrayWnd", $null)
        if ($tbHwnd -ne [IntPtr]::Zero) {
            try { $host_el = [System.Windows.Automation.AutomationElement]::FromHandle($tbHwnd) } catch { $host_el = $null }
        }
        if ($null -eq $host_el) {
            $host_el = $root
            $degraded = $true
            $scopeDesc = "taskbar(未取到 Shell_TrayWnd，已退化为 desktop)"
        } else {
            $scopeDesc = "taskbar(Shell_TrayWnd)"
        }
    } elseif ($scope -eq "desktop") {
        $host_el = $root
        $scopeDesc = "desktop(整个桌面)"
    } elseif ($scope -eq "window") {
        # 显式指定的顶层窗口（2026-12-01 UIA loop）：按句柄精确取根，不做任何"猜"。
        # 取不到就**抛**：这是调用方点名要的窗口，静默退化成桌面只会让结果撒谎。
        try { $host_el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$WindowHwnd) } catch { $host_el = $null }
        if ($null -eq $host_el) {
            throw "cu-shot.ps1: -WindowHwnd $WindowHwnd 取不到 UIA 元素（窗口已关闭 / 句柄无效）"
        }
        $scopeDesc = "window(hwnd=$WindowHwnd / " + $host_el.Current.Name + ")"
    } else {
        if ($fgHwnd -ne [IntPtr]::Zero) {
            try { $host_el = [System.Windows.Automation.AutomationElement]::FromHandle($fgHwnd) } catch { $host_el = $null }
        }
        if ($null -eq $host_el) {
            $host_el = $root
            $degraded = $true
            $scopeDesc = "foreground(取不到前台窗口，已退化为 desktop)"
        } else {
            $scopeDesc = "foreground(" + $host_el.Current.ClassName + " / " + $host_el.Current.Name + ")"
        }
    }
    # ★ P3 · M17：退化后必须按 desktop 的枚举单位 + 预算 + 按窗口跳过走，不许"整树无限扫"。
    $effDesktop = ($isDesktop -or $degraded)
    # 测试/负对照用的退化模拟（默认关）：走与"取不到根窗口"完全相同的分支。
    if ($DegradeForTest) {
        $degraded = $true
        $effDesktop = $true
        $host_el = $root
        $scopeDesc = "$scope(测试模拟退化：按 desktop 枚举)"
    }

    # ── 2026-12-05（任务单 A）：这次枚举的是**哪个窗口**、窗口矩形多大 ──────────
    # 点击回执要判断"点是不是落在这个窗口里"（落在窗口外就不能拿这份清单说"那儿是空白"）。
    # desktop 时 host_el 是根元素（hwnd=0、矩形=整个虚拟屏）。
    $hostHwnd64 = [int64]0
    $hostRectArr = @(0, 0, 0, 0)
    try { $hostHwnd64 = Get-CuHwnd64 $host_el.Current.NativeWindowHandle } catch { $hostHwnd64 = [int64]0 }
    try {
        $hb = $host_el.Current.BoundingRectangle
        if (-not [Double]::IsInfinity($hb.X) -and -not [Double]::IsInfinity($hb.Y)) {
            $hostRectArr = @([int]$hb.X, [int]$hb.Y, [int]$hb.Width, [int]$hb.Height)
        }
    } catch { }

    # ── 枚举宿主进程名（2026-10-23 新增）───────────────────────────────────
    # 干什么：给"这张截图是哪个程序的"一个**机器可用的名字**，好拼成记忆里
    #   的 scope 键（app-<进程名>）。截图返回里那行记忆小广告靠它定位门类。
    # 取不到就留空并让 appScope 为空 —— 记忆那侧拿不到 scope 就不打广告，
    #   绝不能让这行影响截图本身。
    # ★ 不用 P/Invoke 另外要进程号：UIA 元素自带 ProcessId，零额外调用。
    $appProcess = ""
    $appScope = ""
    try {
        $hostProcId = $host_el.Current.ProcessId
        if ($hostProcId -gt 0) {
            $hProc = [Native.Proc]::OpenProcess(0x1000, $false, [uint32]$hostProcId)
            if ($hProc -ne [IntPtr]::Zero) {
                try {
                    $sb = New-Object System.Text.StringBuilder 1024
                    $sbSize = [uint32]1024
                    if ([Native.Proc]::QueryFullProcessImageNameW($hProc, 0, $sb, [ref]$sbSize)) {
                        $appProcess = [System.IO.Path]::GetFileNameWithoutExtension($sb.ToString())
                        $slug = ($appProcess.ToLower() -replace '[^a-z0-9._-]', '')
                        if ($slug.Length -ge 1) { $appScope = "app-$slug" }
                    }
                } finally {
                    [void][Native.Proc]::CloseHandle($hProc)
                }
            }
        }
    } catch {
        $appProcess = ""
        $appScope = ""
    }

    # ── 枚举：desktop 逐顶层窗口；foreground / taskbar 仍是单根（行为不变）───
    # ★ 为什么 desktop 要换枚举单位（BUG-006）：
    #   旧做法是 $root.FindAll(TreeScope.Descendants) —— 一次**跨所有窗口**的全树遍历。
    #   只要有一个窗口的 UIA provider 不答（Chromium/Electron 的 a11y 线程忙、被挂起的
    #   UWP），整次调用就无限期阻塞。2026-11-24 本机复现：同一个 cu-shot.ps1 的 desktop
    #   枚举连续 6 次都没在 25s 内返回；而同一时刻逐窗口枚举 1154 个后代只要 282ms。
    #   ⇒ 改成"每个可见顶层窗口各自 FindAll(Descendants)，结果按元素身份合并去重"。
    # ⚠️ 说清楚局限：单线程 PowerShell **没有任何办法中断**一个已经卡住的跨进程 UIA 调用。
    #   所以下面两个预算只能卡在"两次跨进程调用之间"（换窗口前、读下一个元素前）：
    #     · WindowBudgetMs 单窗口超预算 ⇒ 放弃这个窗口、继续下一个，并**如实记账**
    #     · BudgetMs       整次超预算  ⇒ 不再开新窗口，剩下的记成"没查"
    #   真正卡死的那个窗口仍会拖住这一次调用；硬上界由 Node 侧 kill 进程 + 会话熔断负责。
    $roots = New-Object System.Collections.ArrayList
    if ($effDesktop) {
        foreach ($t in $topEls) { [void]$roots.Add($t) }
    } else {
        [void]$roots.Add($host_el)
    }

    # 试过 CacheRequest 批量取属性(减少跨进程调用),真机测试读到空属性
    # (PS 5.1 + .NET UIA wrapper 的坑),已回退为逐元素 .Current——实测 536 元素
    # 也就 ~150ms;重窗口的长尾由 cu-grab.py 的 12s 超时降级兜底。
    $INTERACTIVE = @("Button", "Hyperlink", "ListItem", "MenuItem", "TabItem",
        "TreeItem", "Edit", "Document", "ComboBox", "CheckBox", "RadioButton",
        "ToggleButton", "DataItem", "Spinner", "Slider", "Custom")
    # ── 2026-12-01 UIA loop：网页正文节点（Text）单独入池 ─────────────────────
    # 旧白名单只有"可交互"类型，而网页正文（段落、标题、列表文字）几乎全是 Text。
    # 它不是可点击控件，所以**只在 -Find 查找时**当候选：不影响 som/scan 的清单。
    $TEXT_NODES = @("Text")
    # ── 2026-12-05（任务单 A · P0-1）：状态位 ────────────────────────────────
    # IsEnabled 已经在 .Current 里（零额外跨进程调用）；选中/勾选要走 Pattern，
    # **只对少数控件类型查** —— 列表类窗口里每个 item 都查一次会把枚举时间翻倍。
    $SEL_TYPES = @("RadioButton", "ListItem", "TabItem", "TreeItem", "DataItem", "MenuItem")
    $TOGGLE_TYPES = @("CheckBox", "ToggleButton")
    $includeText = ($Find -ne "")
    $keepOffscreen = ("$OffscreenMode".ToLower() -ne "drop")
    # 名字长度上限：交互控件按标签 40 字；网页正文节点放到 120 字（关键词常在 40 字之后，
    # 但整段正文塞给模型也浪费 token —— 120 字足够看出这句在讲什么）。
    $INTERACTIVE_NAME_CAP = 40
    $TEXT_NAME_CAP = 120
    # ── 上限分两层 ────────────────────────────────────────────────────────
    # SCAN_CAP 是**安全阀**：只防极端窗口把时间和内存拖爆，不是设计上限。
    # OUT_CAP  才是**发给模型的条数**（token 成本在这一层）。
    # 为什么要分开：以前 60 卡在"扫描"上 —— 想找的元素若排在树序后面就永远找不到，
    # 而且模型看不出被截断。现在扫描放开、截断**可见**（totalInteractive / truncated）。
    $SCAN_CAP = 5000
    $OUT_CAP = 60
    # desktop 且无 -Find 时的**单窗口配额**（2026-12-01）：实测任务栏一个窗口就能把
    # 60 条全吃满，desktop 首扫里豆包一条都没轮到。分窗限额后每类窗口都能露脸。
    $winOutCap = $OUT_CAP
    if ($effDesktop -and $Find -eq "") {
        $winOutCap = [Math]::Max(4, [int][Math]::Ceiling($OUT_CAP / 3.0))
    }
    $elements = New-Object System.Collections.ArrayList
    # 2026-12-05（任务单 C）：与 $elements 同序的元素引用 —— pointProbe 要用它读
    # NativeWindowHandle、事件订阅要用它挂 handler。只在不带 -Find 的扫描清单里
    # 维护（点击回执的快照就是这条路）；带 -Find 时合并顺序会变，这里不维护，
    # pointProbe/事件直接跳过（不猜，报告里写明）。
    $elementRefs = New-Object System.Collections.ArrayList
    # 2026-12-06（任务单 E）：-Find 合并后**没有坐标**的命中单独放这里，不再混进
    # $elements。为什么：视口外的元素拿不到可信坐标，混在候选里会让上层打印
    # "@ (undefined,undefined)"（12-03 事故的触发点），也会让 cu-grab.py 画徽章时
    # 因为 int(el["x"]) 抛错、把整张图的编号全丢掉（实测 2/9 次 som 就这样）。
    # 只留"它存在"这个事实（名字/类型/窗口），绝不给假坐标。
    $unplaceableElements = New-Object System.Collections.ArrayList
    # -Find 命中的元素分三份收（2026-12-01 第 2 轮，按批评者 P2 修）：
    #   ① 可交互命中（elements[0] 就是"按名字点"的目标）
    #   ② **视口内** Text 命中 —— 可点、可核对的优先，不受 TextQuota 限制（只受 OUT_CAP 总槽位限制）
    #   ③ **视口外** Text 命中 —— 单独配额 TextQuota（滚动页里 offscreen 天然排在树序前面，
    #      旧实现按树序边扫边裁会把 ② 全裁光 —— 实测 32 命中/2 个可见 → withXY=0）
    $matchInteractive = New-Object System.Collections.ArrayList
    $matchTextOn = New-Object System.Collections.ArrayList
    $matchTextOff = New-Object System.Collections.ArrayList
    $seen = @{}
    $scanned = 0
    $totalInteractive = 0
    $offscreenInteractive = 0
    $totalText = 0
    $offscreenKept = 0
    $matched = 0
    $matchedInteractive = 0
    $matchedText = 0
    $matchedOnScreen = 0
    # 「可自证」的命中数：**显示出来的名字里真的含关键词**（批评者 P3：全名匹配 + 输出截断
    # 会造出"匹配了但输出行看不到关键词"的弱命中；提前停扫只认可自证的命中，否则继续找）
    $matchedStrong = 0
    $matchedOnScreenStrong = 0
    $textTruncated = $false
    $foundEarly = $false
    $earlyExit = $false
    # ★ N1：早退（收满 OUT_CAP）之后 $totalInteractive 再也没机会递增 —— 那一刻的数
    #   只是**下界**（"至少这么多"），不是"本范围一共这么多"。以前文案写成"共 60 个"，
    #   模型会以为这个窗口只有 60 个可交互元素（实测 dsh 自己的 Chromium 窗口有 1662 个
    #   后代）。字段单独标出来，文案据此说"至少 N 个"；**早退本身保留**（不为计数付扫描成本）。
    $totalInteractiveLowerBound = $false
    # -Find 而 0 匹配时，把"池子里有哪些名字"回给 Node 做相近判断
    # （任务单 06 · BUG-002 的 not-exist / no-match 区分；只作为新字段，不改老字段）
    # ★ 任务单 08b · M12：以前只收**扫描顺序前 12 个**（`$sampleNames.Count -lt 12`），
    #   第 13 个以后出现的相近名永远进不了 Node 的比较。现在分开两份：
    #     · $namePool   扫描全程收集（数量由 SCAN_CAP 兜底），扫描结束后交给
    #                   Get-CuNearNames 挑相近候选 —— 位置不再影响能否被看到；
    #     · $sampleNames 仍只留前 12 个（**老字段语义不变**，老/合成后端兼容用；
    #                   JS 侧现在优先用 nearNames，没有该字段时才回落它）。
    $namePool = New-Object System.Collections.ArrayList
    $sampleNames = New-Object System.Collections.ArrayList
    # desktop 专用计数（只在 desktop 上写进返回结构；foreground / taskbar 的返回保持原样）
    $windowsScanned = 0
    $windowsPartial = 0
    $windowsSkipped = 0
    $windowsNotScanned = New-Object System.Collections.ArrayList
    $partialReason = ""
    $enumSw = [System.Diagnostics.Stopwatch]::StartNew()
    # 调用方点名的"已知会卡"窗口（上次调用在它上面超时过）
    $skipSpec = Get-CuSkipSpec -SkipWindows $SkipWindows -SkipPids $SkipPids
    $skipWinMap = $skipSpec.WinMap
    $legacyPids = $skipSpec.LegacyPids

    # ── 根窗口（任务单 06 · BUG-003）：foreground / taskbar 各自的"那一个窗口" ──
    # pid 走 Win32（不碰 UIA）；名字从开头已经取好的 $topInfo 里按 hwnd 回查。
    $rootInfo = $null
    if (-not $isDesktop) {
        $rootHwnd = [IntPtr]::Zero
        if ($scope -eq "foreground") { $rootHwnd = $fgHwnd }
        elseif ($scope -eq "taskbar" -and $null -ne $tbHwnd -and $tbHwnd -ne [IntPtr]::Zero) { $rootHwnd = $tbHwnd }
        elseif ($scope -eq "window") { $rootHwnd = [IntPtr]$WindowHwnd }
        if ($rootHwnd -ne [IntPtr]::Zero) {
            $rootHwnd64 = Get-CuHwnd64 $rootHwnd
            $rootPid = [uint32]0
            [void][Native.Win]::GetWindowThreadProcessId($rootHwnd, [ref]$rootPid)
            $rootName = ""
            foreach ($ti in $topInfo) {
                if ([int64]$ti.hwnd -eq $rootHwnd64) { $rootName = "$($ti.name)"; break }
            }
            if ($rootName -eq "") {
                foreach ($ti in $topInfo) {
                    if ([int]$ti.pid -eq [int]$rootPid) { $rootName = "$($ti.name)"; break }
                }
            }
            $rootInfo = [ordered]@{ name = $rootName; pid = [int]$rootPid; hwnd = $rootHwnd64 }
        }
    }

    # ── 进度落盘（任务单 06）：plan + 每个窗口的 start ────────────────────────
    # plan = 这次打算查哪些窗口（pid/名字/进程名）。Node 杀掉进程后靠它算出
    # "哪些窗口压根没查"，start 的最后一条 = 卡在谁身上。
    # 以前只有 desktop 写 progress；003 起所有范围都写（foreground/taskbar 只有一行根窗口）。
    if ($ProgressPath -ne "") {
        try {
            $planItems = New-Object System.Collections.ArrayList
            if ($effDesktop) {
                for ($pi = 0; $pi -lt $topInfo.Count; $pi++) {
                    [void]$planItems.Add([ordered]@{
                        name = "$($topInfo[$pi].name)"
                        pid  = [int]$topInfo[$pi].pid
                        hwnd = (Get-CuHwnd64 $topInfo[$pi].hwnd)
                        exe  = (Get-CuExeName ([int]$topInfo[$pi].pid))
                    })
                }
            } else {
                if ($null -ne $rootInfo) {
                    [void]$planItems.Add([ordered]@{
                        name = "$($rootInfo.name)"
                        pid  = [int]$rootInfo.pid
                        hwnd = (Get-CuHwnd64 $rootInfo.hwnd)
                        exe  = (Get-CuExeName ([int]$rootInfo.pid))
                    })
                } else {
                    [void]$planItems.Add([ordered]@{ name = ""; pid = 0; exe = "" })
                }
            }
            $planLine = [ordered]@{ ev = "plan"; scope = $scope; windows = @($planItems) } | ConvertTo-Json -Compress -Depth 4
            [System.IO.File]::AppendAllText($ProgressPath, $planLine + "`n", (New-Object System.Text.UTF8Encoding($false)))
        } catch { }
    }

    # ── 根窗口已知会卡 ⇒ 整个范围直接跳过（不碰 UIA，不赌它这次会不会答）────
    # 只在前一次调用"在这个窗口上超时过"后 10 分钟内发生；结果如实记账。
    if (-not $effDesktop -and (Test-CuWindowSkipped -Info $rootInfo -SkipWinMap $skipWinMap -LegacyPids $legacyPids)) {
        $skipWin = Get-CuSkippedWindow -Info $rootInfo -Why "known-blocking"
        if ($ProgressPath -ne "") {
            try {
                $skipLine = [ordered]@{ ev = "skip"; pid = [int]$rootInfo.pid; hwnd = (Get-CuHwnd64 $rootInfo.hwnd); name = "$($rootInfo.name)"; exe = "$($skipWin.exe)"; why = "known-blocking" } | ConvertTo-Json -Compress
                [System.IO.File]::AppendAllText($ProgressPath, $skipLine + "`n", (New-Object System.Text.UTF8Encoding($false)))
            } catch { }
        }
        $uiSkip = [ordered]@{
            screen           = "primary $($bounds.Width)x$($bounds.Height)"
            scope            = $scope
            scopeDesc        = $scopeDesc
            process          = $appProcess
            appScope         = $appScope
            find             = $Find
            matched          = 0
            totalInteractive = 0
            truncated        = $false
            earlyExit        = $false
            scanCap          = $SCAN_CAP
            outputCap        = $OUT_CAP
            windows          = $windows
            elements         = @()
            windowsScanned   = 0
            windowsPartial   = 0
            windowsSkipped   = 1
            partial          = $true
            partialReason    = "known-blocking"
            enumMs           = 0
            windowBudgetMs   = $WindowBudgetMs
            budgetMs         = $BudgetMs
            windowsNotScanned = @($skipWin)
        }
        [System.IO.File]::WriteAllText($ElementsPath, ($uiSkip | ConvertTo-Json -Depth 4),
            (New-Object System.Text.UTF8Encoding($false)))
        $metaSkip = [ordered]@{
            width           = $bounds.Width
            height          = $bounds.Height
            elements        = 0
            scope           = $scope
            process         = $appProcess
            appScope        = $appScope
            truncated       = $false
            earlyExit       = $false
            windowsScanned  = 0
            windowsPartial  = 0
            windowsSkipped  = 1
            partial         = $true
            partialReason   = "known-blocking"
            enumMs          = 0
            windowBudgetMs  = $WindowBudgetMs
            budgetMs        = $BudgetMs
            windowsNotScanned = @($skipWin)
        }
        if ($Find -ne "") { $metaSkip.matched = 0 }
        return $metaSkip
    }

    for ($ri = 0; $ri -lt $roots.Count; $ri++) {
        # 整次预算：到点就不再开新窗口 —— 剩下的**如实记成"没查"**，不假装查过
        if ($effDesktop -and $BudgetMs -gt 0 -and $enumSw.ElapsedMilliseconds -ge $BudgetMs) {
            if ($partialReason -eq "") { $partialReason = "total-budget" }
            for ($rj = $ri; $rj -lt $roots.Count; $rj++) {
                $windowsSkipped++
                [void]$windowsNotScanned.Add((Get-CuSkippedWindow -Info $topInfo[$rj] -Why "total-budget"))
            }
            break
        }
        $winPid = 0
        $winInfo = $null
        if ($effDesktop) {
            if ($null -ne $topInfo[$ri]) { $winPid = [int]$topInfo[$ri].pid; $winInfo = $topInfo[$ri] }
        } elseif ($null -ne $rootInfo) {
            $winPid = [int]$rootInfo.pid
            $winInfo = $rootInfo
        }
        # ★ P3 · M18：命中的元素要带"它属于哪个顶层窗口"（hwnd + 标题）。
        #   上层（cu_act）点击前拿它跟 GetForegroundWindow 对账：目标窗口不在前台
        #   ⇒ 拒绝点击。只看坐标属于谁不够 —— 后台窗口被盖住时，坐标底下是上层窗口。
        $winHwndCur = [int64]0
        $winNameCur = ""
        if ($null -ne $winInfo) {
            $winHwndCur = Get-CuHwnd64 $winInfo.hwnd
            $winNameCur = "$($winInfo.name)"
        }
        if ($effDesktop -and (Test-CuWindowSkipped -Info $winInfo -SkipWinMap $skipWinMap -LegacyPids $legacyPids)) {
            $windowsSkipped++
            if ($partialReason -eq "") { $partialReason = "known-blocking" }
            [void]$windowsNotScanned.Add((Get-CuSkippedWindow -Info $topInfo[$ri] -Why "known-blocking"))
            if ($ProgressPath -ne "") {
                try {
                    $skipLine = [ordered]@{ ev = "skip"; pid = $winPid; hwnd = (Get-CuHwnd64 $topInfo[$ri].hwnd); name = "$($topInfo[$ri].name)"; exe = (Get-CuExeName $winPid); why = "known-blocking" } | ConvertTo-Json -Compress
                    [System.IO.File]::AppendAllText($ProgressPath, $skipLine + "`n", (New-Object System.Text.UTF8Encoding($false)))
                } catch { }
            }
            continue
        }
        # 进度落盘：Node 侧杀进程之后，靠最后一行 start 说出"卡在哪个窗口的什么进程"。
        # 追加式（不是覆盖）：进程被杀在写一半，前面几行还在。
        # 任务单 06 起 foreground / taskbar 也写（只有一行根窗口）。
        if ($ProgressPath -ne "") {
            try {
                $startHwnd = [int64]0
                if ($effDesktop) {
                    $startName = "$($topInfo[$ri].name)"
                    $startHwnd = Get-CuHwnd64 $topInfo[$ri].hwnd
                } elseif ($null -ne $rootInfo) {
                    $startName = "$($rootInfo.name)"
                    $startHwnd = Get-CuHwnd64 $rootInfo.hwnd
                } else {
                    $startName = ""
                }
                $pline = [ordered]@{ ev = "start"; pid = $winPid; hwnd = $startHwnd; name = $startName; exe = (Get-CuExeName $winPid) } | ConvertTo-Json -Compress
                [System.IO.File]::AppendAllText($ProgressPath, $pline + "`n", (New-Object System.Text.UTF8Encoding($false)))
            } catch { }
        }
        $wSw = [System.Diagnostics.Stopwatch]::StartNew()
        $wAll = $null
        try {
            $wAll = $roots[$ri].FindAll(
                [System.Windows.Automation.TreeScope]::Descendants,
                [System.Windows.Automation.Condition]::TrueCondition)
        } catch {
            # 单个窗口取不到就跳过它 —— 一个坏窗口不该让整个 desktop 整体失败
            if (-not $effDesktop) { throw }
            $windowsSkipped++
            if ($partialReason -eq "") { $partialReason = "findall-error" }
            [void]$windowsNotScanned.Add((Get-CuSkippedWindow -Info $topInfo[$ri] -Why "findall-error"))
            continue
        }
        $windowBudgetHit = $false
        $winAdded = 0
        foreach ($el in $wAll) {
            if ($scanned -ge $SCAN_CAP) { break }
            # 单窗口预算：卡在两次跨进程调用之间检查（下面每个 .Current 都是一次跨进程读）
            if ($effDesktop -and $WindowBudgetMs -gt 0 -and $wSw.ElapsedMilliseconds -ge $WindowBudgetMs) {
                $windowBudgetHit = $true
                break
            }
            $scanned++
            try { $cur = $el.Current } catch { continue }
            $isOffscreen = [bool]$cur.IsOffscreen
            $ctype = $cur.ControlType.ProgrammaticName -replace "^ControlType\.", ""
            $isInteractive = ($INTERACTIVE -contains $ctype)
            $isTextNode = ($includeText -and ($TEXT_NODES -contains $ctype))
            if (-not $isInteractive -and -not $isTextNode) { continue }
            # offscreen：只有 -Find 才保留并标记（网页正文绝大多数在视口外）；
            # 没有 -Find 的 som/扫描清单保持旧行为（丢弃），否则元素清单会翻几倍。
            if ($isOffscreen -and (-not $keepOffscreen -or -not $includeText)) { continue }
            $r = $cur.BoundingRectangle
            if ($r.Width -lt 2 -or $r.Height -lt 2) { continue }
            # ★ 2026-12-01：匹配用**完整名字**、输出才截断 —— 网页正文节点动辄上百字，
            #   关键词常在 40 字之后（实测"HBM 架构…64 通道 + 5 层 W2W 混合键合…"被 40 字
            #   截掉后漏匹配）。交互控件仍按 40 字截断（模型看的是标签），正文放到 120 字。
            $rawName = ($cur.Name -replace "\s+", " ").Trim()
            if ($rawName.Length -eq 0 -and $cur.AutomationId.Length -eq 0) { continue }
            $nameCap = $INTERACTIVE_NAME_CAP
            if ($isTextNode) { $nameCap = $TEXT_NAME_CAP }
            $name = $rawName
            if ($name.Length -gt $nameCap) { $name = $name.Substring(0, $nameCap) }
            $cx = [int]($r.X + $r.Width / 2)
            $cy = [int]($r.Y + $r.Height / 2)
            $inScreen = (-not ($cx -lt 0 -or $cy -lt 0 -or $cx -ge $bounds.Width -or $cy -ge $bounds.Height))
            # 旧行为：中心不在屏内的元素点了也是错的，直接丢。
            # -Find 例外：正文可能在视口外，保留并标 offscreen，但**不给坐标**
            # （避免模型/上层拿视口外的坐标直接去点）。
            if (-not $inScreen -and -not $includeText) { continue }
            $key = "$rawName|$ctype|$cx|$cy"
            if ($seen.ContainsKey($key)) { continue }
            $seen[$key] = $true
            $offscreenFlag = ($isOffscreen -or -not $inScreen)
            # ── 2026-12-05（任务单 A）：可用 / 选中 / 勾选 ──────────────────
            # 只有**保留下来的**元素才读（读一次就是一次跨进程调用）。
            # 读不到就保持 -1 = "这项没读到"，绝不把"没读到"当成"没选中/没禁用"。
            $enabledCur = $true
            try { $enabledCur = [bool]$cur.IsEnabled } catch { $enabledCur = $true }
            $selCur = -1
            $tgCur = -1
            if ($isInteractive) {
                if ($SEL_TYPES -contains $ctype) {
                    try {
                        $patSel = $null
                        if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$patSel)) {
                            if ($patSel.Current.IsSelected) { $selCur = 1 } else { $selCur = 0 }
                        }
                    } catch { }
                }
                if ($TOGGLE_TYPES -contains $ctype) {
                    try {
                        $patTg = $null
                        if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$patTg)) {
                            $tgCur = [int]$patTg.Current.ToggleState
                        }
                    } catch { }
                }
            }
            $rectCur = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height)
            # ★ 第 2 轮（批评者 P6）：totalInteractive 恢复旧口径 —— **只数视口内可交互元素**；
            #   视口外可交互元素单独记 offscreenInteractive，不混进"本范围共 N 个可交互元素"。
            if ($isInteractive) {
                if ($offscreenFlag) { $offscreenInteractive++ } else { $totalInteractive++ }
            } else { $totalText++ }
            if ($offscreenFlag) { $offscreenKept++ }
            # 池子里都有哪些名字：-Find 且还没匹配到时收集（第 13 个及以后也要收 —— 08b · M12）
            if ($Find -ne "" -and $matched -eq 0) {
                [void]$namePool.Add($name)
                if ($sampleNames.Count -lt 12) { [void]$sampleNames.Add($name) }
            }
            # -Find：按名字子串过滤（大小写不敏感）。**在扫描之后过滤**，所以不会
            # 因为"要找的东西排在树序后面"而漏掉 —— 这正是把上限从扫描挪到输出的意义。
            # ★ 匹配用完整名字 $rawName（输出用的 $name 可能已按上限截断）。
            if ($Find -ne "" -and $rawName.IndexOf($Find, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
            $matched++
            if (-not $offscreenFlag) { $matchedOnScreen++ }
            if ($isInteractive) { $matchedInteractive++ } else { $matchedText++ }
            # ★ 第 3 轮（批评者 P7/P3）：命中项**先构造最终展示名**、再判"可自证"。
            #   旧版"先截断 → 命中后补固定左移 30 的片段 → 自证仍用截断名"有两个坑：
            #   ① 关键词长于片段剩余长度时看不到完整关键词；② 长关键词永远 weak（停扫收益消失）。
            #   现在：展示名按关键词居中构造（保留关键词 + 前后各 ~20 字），展示名定稿后再判自证，
            #   展示名与"可自证"用同一事实源。
            $kwCmp = [System.StringComparison]::OrdinalIgnoreCase
            if ($name.IndexOf($Find, $kwCmp) -lt 0 -and $rawName.Length -gt $name.Length) {
                $mi = $rawName.IndexOf($Find, $kwCmp)
                $st = [Math]::Max(0, $mi - 20)
                $cap = [Math]::Max($nameCap, $Find.Length + 40)
                $ln = [Math]::Min($cap, $rawName.Length - $st)
                $name = $rawName.Substring($st, $ln)
                if ($st -gt 0) { $name = "…" + $name }
            }
            $selfEvident = ($name.IndexOf($Find, $kwCmp) -ge 0)
            if ($selfEvident) {
                $matchedStrong++
                if (-not $offscreenFlag) { $matchedOnScreenStrong++ }
            }
            if ($Find -eq "") {
                # ── 无 -Find：som / 扫描清单（旧行为，只多了 desktop 的单窗口配额）──
                if ($elements.Count -ge $OUT_CAP) { $earlyExit = $true; break }
                if ($effDesktop -and $winAdded -ge $winOutCap) { break }   # 本窗口配额满，换下一个窗口
                [void]$elements.Add([ordered]@{
                        i = $elements.Count + 1; name = $name; type = $ctype; x = $cx; y = $cy
                        winHwnd = $winHwndCur; winName = $winNameCur
                        _r = $rectCur; _en = $enabledCur; _sel = $selCur; _tg = $tgCur
                        _hw = (Get-CuHwnd64 $cur.NativeWindowHandle)
                    })
                [void]$elementRefs.Add($el)
                $winAdded++
                if ($elements.Count -ge $OUT_CAP) { $earlyExit = $true; break }
            } elseif ($isInteractive) {
                if ($matchInteractive.Count -lt $OUT_CAP) {
                    $item = [ordered]@{ i = 0; name = $name; type = $ctype; winHwnd = $winHwndCur; winName = $winNameCur; _r = $rectCur; _en = $enabledCur; _sel = $selCur; _tg = $tgCur }
                    if ($offscreenFlag) { $item.offscreen = $true } else { $item.x = $cx; $item.y = $cy }
                    [void]$matchInteractive.Add($item)
                }
            } elseif (-not $offscreenFlag) {
                # 视口内 Text 命中：可点/可核对优先，**不占 TextQuota**（只受 OUT_CAP 总槽位限制）
                if ($matchTextOn.Count -lt $OUT_CAP) {
                    [void]$matchTextOn.Add([ordered]@{ i = 0; name = $name; type = $ctype; x = $cx; y = $cy; winHwnd = $winHwndCur; winName = $winNameCur; _r = $rectCur; _en = $enabledCur; _sel = $selCur; _tg = $tgCur })
                } else {
                    $textTruncated = $true
                }
            } else {
                # 视口外 Text 命中：单独配额（滚动页里这类天然最多，不能把可见命中挤掉）
                if ($matchTextOff.Count -lt $TextQuota) {
                    [void]$matchTextOff.Add([ordered]@{ i = 0; name = $name; type = $ctype; offscreen = $true; winHwnd = $winHwndCur; winName = $winNameCur; _r = $rectCur; _en = $enabledCur; _sel = $selCur; _tg = $tgCur })
                } else {
                    $textTruncated = $true
                }
            }
        }
        # -Find 命中清单合并：可交互 → 视口内 Text → 视口外 Text（第 2 轮 P2）。
        # 总量回到 OUT_CAP（批评者 P6：旧式 60+20=80 超过 outputCap，模型看到的条数口径漂移）。
        # -Find 命中清单合并：可交互 → 视口内 Text → 视口外 Text（第 2 轮 P2）。
        # 总量回到 OUT_CAP（批评者 P6：旧式 60+20=80 超过 outputCap，模型看到的条数口径漂移）。
        # ★ 2026-12-06（任务单 E）：合并后再**按有没有坐标**拆成两份 ——
        #   · $elements     = 有坐标的候选（编号 1..N；徽章 / 候选 / 点击都只用它）
        #   · $unplaceable  = 没有坐标的命中（视口外可交互 + 视口外 Text），只留事实、不给坐标
        #   OUT_CAP 仍按"候选"计数；被截掉的照旧算 truncated。
        if ($Find -ne "") {
            $merged = New-Object System.Collections.ArrayList
            foreach ($it in $matchInteractive) { [void]$merged.Add($it) }
            foreach ($it in $matchTextOn) { [void]$merged.Add($it) }
            foreach ($it in $matchTextOff) { [void]$merged.Add($it) }
            $put = New-Object System.Collections.ArrayList
            $unp = New-Object System.Collections.ArrayList
            foreach ($it in $merged) {
                # 只认"真的有数值坐标"：$null / 缺键 / 非数字一律当没有（绝不填 0 假坐标）
                $hx = $it.Contains("x") -and ($null -ne $it["x"]) -and ("$($it["x"])" -match '^-?\d+$')
                $hy = $it.Contains("y") -and ($null -ne $it["y"]) -and ("$($it["y"])" -match '^-?\d+$')
                if ($hx -and $hy) { [void]$put.Add($it) } else { [void]$unp.Add($it) }
            }
            if ($put.Count -gt $OUT_CAP) {
                $textTruncated = $true
                while ($put.Count -gt $OUT_CAP) { $put.RemoveAt($put.Count - 1) }
            }
            $elements = $put
            $mi = 0
            foreach ($it in $elements) { $mi++; $it.i = $mi }
            foreach ($it in $unp) {
                [void]$unplaceableElements.Add([ordered]@{
                    name = "$($it["name"])"; type = "$($it["type"])"; offscreen = $true
                    winHwnd = $it["winHwnd"]; winName = $it["winName"]
                })
            }
        }
        if ($effDesktop -and $scanned -ge $SCAN_CAP) {
            # 安全阀满了：当前窗口只扫了一部分，后面的窗口一个都没进 —— 都记成"没查"
            $windowsPartial++
            if ($partialReason -eq "") { $partialReason = "scan-cap" }
            [void]$windowsNotScanned.Add((Get-CuSkippedWindow -Info $topInfo[$ri] -Why "scan-cap"))
            for ($rj = $ri + 1; $rj -lt $roots.Count; $rj++) {
                $windowsSkipped++
                [void]$windowsNotScanned.Add((Get-CuSkippedWindow -Info $topInfo[$rj] -Why "scan-cap"))
            }
            break
        }
        if ($effDesktop) {
            if ($windowBudgetHit) {
                $windowsPartial++
                if ($partialReason -eq "") { $partialReason = "window-budget" }
                [void]$windowsNotScanned.Add((Get-CuSkippedWindow -Info $topInfo[$ri] -Why "window-budget"))
            } else {
                $windowsScanned++
            }
        }
        # ── 2026-12-01：-Find 命中后不再扫后面的窗口 ──────────────────────────
        # 为什么必须加：desktop 上"下一个窗口"可能是 UIA provider 卡死的窗口。实测
        # WorkBuddy 的 FindAll(Descendants) 单次阻塞 40+ 秒，而预算只能卡在两次跨进程
        # 调用之间 —— 产品 9s 硬超时会被它整个吃掉，命中的结果也回不去。
        # 停的时机由 -StopOnMatch 决定：点击路径要"可点的命中"，查询路径要"任意命中"。
        # ★ 第 2 轮（批评者 P3）：只认**可自证**的命中（输出名里看得到关键词）。
        #   长字符串（如 230 字按钮里第 48 字才是关键词）不算数 —— 继续扫，别为一条
        #   模型看不出命中在哪的弱命中，把后面真正有正文的窗口跳过并记为"没查"。
        # 停下之后剩下的窗口**如实记成"没查"**（不假装查完）。
        $stopMode = "$StopOnMatch".ToLower()
        $stopNow = $false
        if ($effDesktop -and $Find -ne "") {
            if ($stopMode -eq "any" -and $matchedStrong -gt 0) { $stopNow = $true }
            elseif ($stopMode -eq "clickable" -and $matchedOnScreenStrong -gt 0) { $stopNow = $true }
        }
        if ($stopNow) {
            $foundEarly = $true
            if ($partialReason -eq "") { $partialReason = "found-early" }
            for ($rj = $ri + 1; $rj -lt $roots.Count; $rj++) {
                $windowsSkipped++
                [void]$windowsNotScanned.Add((Get-CuSkippedWindow -Info $topInfo[$rj] -Why "found-early"))
            }
            break
        }
        if ($effDesktop -and $ProgressPath -ne "") {
            # 部分结果落盘（任务单 06 · BUG-001）：万一在后面的窗口上卡死/被杀，
            # Node 还能拿到"前面几个窗口已经找到的元素"，而不是颗粒无收。
            try {
                $partialObj = [ordered]@{
                    elements         = @($elements)
                    totalInteractive = $totalInteractive
                    matched          = $matched
                    windowsScanned   = $windowsScanned
                    windowsPartial   = $windowsPartial
                    windowsSkipped   = $windowsSkipped
                }
                [System.IO.File]::WriteAllText($ProgressPath + ".partial.json",
                    ($partialObj | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
            } catch { }
        }
        if ($earlyExit) { break }
    }

    # ── 2026-12-05（任务单 A）：把内部状态拆到 ux，别污染给模型看的 elements ──
    # ux 每行：[i, left, top, width, height, enabled(0/1), selected(-1/0/1), toggle(-1/0/1/2)]
    #   · 只在**禁用**时给 elements 补 enabled:false（正常元素不加字段，省 token）；
    #   · _r/_en/_sel/_tg 是临时键，写完 ux 立刻删掉 —— 模型看到的元素形状与改前一致。
    # ★ 必须放在 for($ri) 循环**之后**：desktop 会跨多个窗口往 $elements 里追加，
    #   放在循环里会把前面的元素重复算一遍。
    $ux = New-Object System.Collections.ArrayList
    foreach ($it in $elements) {
        $ri = 0; $rj = 0; $rw = 0; $rh = 0
        $ren = 1; $rsel = -1; $rtg = -1
        $rhw = [int64]0
        $tmpR = $it["_r"]
        if ($null -ne $tmpR -and @($tmpR).Count -ge 4) {
            $ri = [int]$tmpR[0]; $rj = [int]$tmpR[1]; $rw = [int]$tmpR[2]; $rh = [int]$tmpR[3]
        }
        if ($null -ne $it["_en"]) { if ([bool]$it["_en"]) { $ren = 1 } else { $ren = 0 } }
        if ($null -ne $it["_sel"]) { $rsel = [int]$it["_sel"] }
        if ($null -ne $it["_tg"]) { $rtg = [int]$it["_tg"] }
        if ($null -ne $it["_hw"]) { $rhw = [int64]$it["_hw"] }
        # 第 9 列 = 元素自己的原生窗口句柄（0 = 没有，例如 Chromium 内容元素）。
        # 内部字段，给「同窗口浮层」判定用；模型可见的 elements 形状不变。
        [void]$ux.Add(@([int]$it["i"], $ri, $rj, $rw, $rh, $ren, $rsel, $rtg, $rhw))
        if ($ren -eq 0) { $it["enabled"] = $false }
        $it.Remove("_r"); $it.Remove("_en"); $it.Remove("_sel"); $it.Remove("_tg"); $it.Remove("_hw")
    }

    # ── 0 匹配时挑"名字相近"的候选（任务单 08b · M12）────────────────────────
    # 以前采样只取扫描顺序前 12 个名字 ⇒ 第 13 个之后的相近名永远不会被 Node 看到。
    # 现在对**扫描全程收集的完整名字清单**调纯函数挑候选，只回传相近的（≤50 条），
    # 超上限带 nearNamesTruncated 标记 —— 有界，但不把"没查全"说成"确实没有"。
    $nearNames = @()
    $nearNamesTruncated = $false
    if ($Find -ne "" -and $matched -eq 0 -and $namePool.Count -gt 0) {
        $near = Get-CuNearNames -Names @($namePool) -Find $Find -Max 50
        $nearNames = @($near.names)
        $nearNamesTruncated = ($near.truncated -eq $true)
    }

    # truncated 的含义是「**输出被 OUT_CAP 截掉了**」，不是「范围内还有别的元素」。
    # 用了 -Find 时，池子是"匹配数"而不是"全部可交互数" —— 否则匹配到 2 个也会被误报成截断。
    # ★ 2026-12-01：Text 有自己的配额，被配额截掉也算截断（U10：截断必须在输出里可见）。
    $pool = $totalInteractive
    if ($Find -ne "") { $pool = $matched }
    # ★ E：unplaceable 也算"已经如实交代过的命中"，不能因此误报"输出被截断"
    $isTruncated = ($pool -gt ($elements.Count + $unplaceableElements.Count)) -or $earlyExit -or $textTruncated
    # ★ N1：早退只发生在"收满 OUT_CAP"那一刻；扫到 SCAN_CAP 安全阀也会让计数停住 ——
    #   两种情况下 $totalInteractive 都只是**下界**（"至少 N 个"），不是精确总数。
    if ($earlyExit -or $scanned -ge $SCAN_CAP) { $totalInteractiveLowerBound = $true }
    $meta.elements = $elements.Count
    # 2026-12-06（任务单 E）：没有坐标、没进候选的命中数（只新增字段）
    $meta.unplaceable = $unplaceableElements.Count
    # 2026-12-01 UIA loop：Text / offscreen 的账（新增字段，老字段一个不动）
    $meta.totalText = $totalText
    $meta.offscreenKept = $offscreenKept
    $meta.offscreenInteractive = $offscreenInteractive
    $meta.textQuota = $TextQuota
    if ($Find -ne "") {
        $meta.matchedInteractive = $matchedInteractive
        $meta.matchedText = $matchedText
        $meta.matchedStrong = $matchedStrong
        if ($textTruncated) { $meta.textTruncated = $true }
    }
    $meta.scope = $scope
    # ★ P3 · M17：退化要说出来（模型/审计都能看到），别只藏在 scopeDesc 的文案里。
    if ($degraded) { $meta.degraded = "desktop" }
    $meta.process = $appProcess
    $meta.appScope = $appScope
    $meta.truncated = $isTruncated
    $meta.earlyExit = $earlyExit
    # ★ N1：totalInteractive 是下界（早退没数完）时明确标出来，别让上层当精确总数用。
    if ($totalInteractiveLowerBound) { $meta.totalInteractiveLowerBound = $true }
    if ($Find -ne "") { $meta.matched = $matched }
    if ($Find -ne "" -and $sampleNames.Count -gt 0) { $meta.sampleNames = $sampleNames }
    if ($nearNames.Count -gt 0) { $meta.nearNames = $nearNames }
    if ($nearNamesTruncated) { $meta.nearNamesTruncated = $true }
    $ui = [ordered]@{
        screen           = "primary $($bounds.Width)x$($bounds.Height)"
        scope            = $scope
        scopeDesc        = $scopeDesc
        process          = $appProcess
        appScope         = $appScope
        find             = $Find
        matched          = $matched
        totalInteractive = $totalInteractive
        totalText        = $totalText
        offscreenKept    = $offscreenKept
        offscreenInteractive = $offscreenInteractive
        truncated        = $isTruncated
        earlyExit        = $earlyExit
        scanCap          = $SCAN_CAP
        outputCap        = $OUT_CAP
        textQuota        = $TextQuota
        windows          = $windows
        elements         = $elements
        unplaceable      = @($unplaceableElements)
    }
    # ★ N1：只在"计数被早退截断"时才带这个字段（老后端没有它 = 精确总数）。
    if ($totalInteractiveLowerBound) { $ui.totalInteractiveLowerBound = $true }
    if ($degraded) { $ui.degraded = "desktop" }
    if ($Find -ne "") {
        $ui.matchedInteractive = $matchedInteractive
        $ui.matchedText = $matchedText
        $ui.matchedStrong = $matchedStrong
        if ($textTruncated) { $ui.textTruncated = $true }
    }
    if ($Find -ne "" -and $sampleNames.Count -gt 0) { $ui.sampleNames = $sampleNames }
    # 任务单 08b · M12：全量扫描后挑出的相近候选（≤50 条，内部字段，不进模型可见输出）
    if ($nearNames.Count -gt 0) { $ui.nearNames = $nearNames }
    if ($nearNamesTruncated) { $ui.nearNamesTruncated = $true }
    # 非 desktop 只有一个根窗口：枚举跑到这里没抛异常 = 它被查过了
    if (-not $effDesktop) { $windowsScanned = 1 }
    # ── 这次到底查了/没查多少，如实报出来（任务单 06 · BUG-003：所有范围都写）──
    # 以前只在 desktop 上写；现在 foreground / taskbar 也写（**只新增字段**，
    # 已有字段一个不动）。计数口径（都是计数，不是判断）：
    #   windowsScanned 整个查完了 / windowsPartial 查了一半被预算掐断 /
    #   windowsSkipped 一个元素都没进过。
    $meta.windowsScanned = $windowsScanned
    $meta.windowsPartial = $windowsPartial
    $meta.windowsSkipped = $windowsSkipped
    $meta.partial = (($windowsPartial + $windowsSkipped) -gt 0)
    $meta.enumMs = $enumSw.ElapsedMilliseconds
    $meta.windowBudgetMs = $WindowBudgetMs
    $meta.budgetMs = $BudgetMs
    if ($partialReason -ne "") { $meta.partialReason = $partialReason }
    if ($windowsNotScanned.Count -gt 0) { $meta.windowsNotScanned = $windowsNotScanned }
    if ($foundEarly) { $meta.foundEarly = $true }
    $ui.windowsScanned = $windowsScanned
    $ui.windowsPartial = $windowsPartial
    $ui.windowsSkipped = $windowsSkipped
    $ui.partial = (($windowsPartial + $windowsSkipped) -gt 0)
    $ui.enumMs = $enumSw.ElapsedMilliseconds
    $ui.windowBudgetMs = $WindowBudgetMs
    $ui.budgetMs = $BudgetMs
    if ($partialReason -ne "") { $ui.partialReason = $partialReason }
    if ($windowsNotScanned.Count -gt 0) { $ui.windowsNotScanned = $windowsNotScanned }
    if ($foundEarly) { $ui.foundEarly = $true }
    # ── 2026-12-05（任务单 A）：结构对比要用的内部字段 ───────────────────────
    # hostHwnd/hostRect：这次枚举的是哪个窗口；ux：每个元素的矩形/可用/选中/勾选。
    # 这几个键**不进模型可见输出**（index.js 只取 elements 交给模型）。
    $meta.hostHwnd = $hostHwnd64
    $meta.hostRect = $hostRectArr
    $ui.hostHwnd = $hostHwnd64
    $ui.hostRect = $hostRectArr
    $ui.ux = $ux
    # 2026-12-05（任务单 C）：点命中/浮层探针 + 事件订阅（都在这同一个请求里做，
    # 不额外起进程、不额外 IPC）。带 -Find 时 $elements 是合并后的顺序，$elementRefs
    # 不对应，跳过探针（不猜）。
    if ($hasPoint -and $Find -eq "") {
        $probe = Get-CuPointProbe -Elements $elements -Ux $ux -ElementRefs $elementRefs -HostHwnd $hostHwnd64 -X $PointX -Y $PointY -EnableZ (-not $NoZOrder)
        $meta.pointProbe = $probe
        $ui.pointProbe = $probe
        if ($WatchEvents) {
            $wi = $null
            if ($probe.hitI -gt 0) {
                $wi = Start-CuUiaWatch -ElementRefs $elementRefs -HitI $probe.hitI -MaxParents $WatchParents
            } else {
                $wi = [ordered]@{ ok = $false; error = "no-hit-element" }
            }
            $meta.watch = $wi
        }
    } elseif ($WatchEvents) {
        $meta.watch = [ordered]@{ ok = $false; error = "watch-needs-point-and-no-find" }
    }
    [System.IO.File]::WriteAllText($ElementsPath, ($ui | ConvertTo-Json -Depth 4),
        (New-Object System.Text.UTF8Encoding($false)))
    return $meta
}
