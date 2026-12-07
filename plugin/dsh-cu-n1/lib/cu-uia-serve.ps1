# cu-uia-serve.ps1 — **常驻** UIA 服务（2026-10-16 新增）
#
# 解决什么（实测数字）：
#     powershell.exe 空启动          493 / 535 / 538 ms
#     启动 + -File 解析整个脚本       ~1468 ms（≈ 启动 500ms + 解析/加载 ~900ms）
#     UIA 枚举本身                    24 + 9 ms（小窗口；大窗口据代码注释 150~500ms）
#   ⇒ 每次调用里 **约 1 秒花在"起进程 + 加载程序集 + 解析脚本"上**，与枚举无关。
#   常驻之后这笔只在启动那一次付，之后每次只剩枚举本身。
#
# ── 通信协议：**文件队列 + FileSystemWatcher**（刻意不用 stdin/stdout 管道）────
#   为什么不用管道：Node 与 PowerShell 之间的管道要走控制台代码页，中文关键词
#   （"微信"/"开始"）与 UIA 读回来的中文元素名都可能被搞坏；而且管道方案在受限
#   环境下**根本起不来**（实测 Node 侧 `spawn` 带 pipe 直接 EPERM）。
#   文件方案：编码由**调用方显式指定 UTF-8**，与代码页无关，也不依赖管道。
#
#   · 请求：<QueueDir>\req-<id>.json
#       { "elementsPath": "<结果写哪>", "scope": "foreground|taskbar|desktop", "find": "关键词" }
#       或（2026-10-22 新增的点命中测试；不需要 elementsPath）
#       { "op": "point", "x": 1234, "y": 567 }
#   · 应答：<QueueDir>\res-<id>.json
#       { "ok": true, ...meta }  或  { "ok": false, "error": "..." }
#       op=point 时是 { "ok": true, "atPoint": { name, type, class, x, y } }（取不到则 atPoint=null）
#     （id 取自请求文件名，Node 只认自己那个 id，天然不会串台）
#   · 心跳：<QueueDir>\heartbeat.txt —— 父进程每 10s 摸一次；超过 HeartbeatStaleSec
#     没动过 ⇒ 父进程没了 ⇒ **自杀**（不留孤儿进程）。
#   · 启动时扫一遍队列：把"进程还没起来时写下的请求"补做掉（不然第一个请求会白等）。
#
# !!! MUST stay UTF-8 WITH BOM !!! 同 cu-shot.ps1：无 BOM 时 PS 5.1 按 ANSI 读，
#     GBK 解码会吞掉中文注释后的换行、把下一行代码并进注释（见 ROADMAP-VERIFY §D6）。
param(
    [Parameter(Mandatory = $true)][string]$QueueDir,
    [int]$HeartbeatStaleSec = 45
)
$ErrorActionPreference = "Stop"

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $here "cu-uia.ps1")
Init-CuUia

if (-not (Test-Path $QueueDir)) { New-Item -ItemType Directory -Path $QueueDir -Force | Out-Null }

$utf8 = New-Object System.Text.UTF8Encoding($false)

function Write-JsonFile([string]$p, $obj) {
    [System.IO.File]::WriteAllText($p, ($obj | ConvertTo-Json -Compress -Depth 5), $utf8)
}

# 处理一个请求文件；无论如何都要产出 res-<id>.json（否则 Node 会一直等）
function Invoke-OneRequest([string]$reqPath) {
    $name = [System.IO.Path]::GetFileName($reqPath)          # req-<id>.json
    $id = $name.Substring(4, $name.Length - 4 - 5)           # 去掉 "req-" 与 ".json"
    $resPath = Join-Path $QueueDir "res-$id.json"
    try {
        $req = [System.IO.File]::ReadAllText($reqPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        $op = "$($req.op)".Trim().ToLower()
        if ($op -eq "point") {
            # 点命中测试：只问"这个坐标底下是谁"，不枚举整棵树
            $info = Get-CuUiaAtPoint -X ([int]$req.x) -Y ([int]$req.y)
            Write-JsonFile $resPath ([ordered]@{ ok = $true; atPoint = $info })
        } elseif ($op -eq "watch_stop") {
            # 2026-12-05（任务单 C）：显式注销事件订阅（异常路径的兜底；正常由 poll 注销）
            Stop-CuUiaWatch
            Write-JsonFile $resPath ([ordered]@{ ok = $true; stopped = $true })
        } elseif ($op -eq "watch_poll") {
            # 等事件：最多 timeoutMs，收到就早返回；无论结果都注销 handler（防泄漏）
            $to = 250
            if ($null -ne $req.timeoutMs) { $to = [int]$req.timeoutMs }
            $ev = Wait-CuUiaWatch -TimeoutMs $to
            Write-JsonFile $resPath ([ordered]@{
                ok = $true; events = @($ev.events); active = $ev.active
                waitedMs = $ev.waitedMs; target = $ev.target
            })
        } else {
            # desktop 专用预算（可选字段；没传就是 0 / 3000，与旧调用方兼容）
            $budgetMs = 0
            if ($null -ne $req.budgetMs) { $budgetMs = [int]$req.budgetMs }
            $windowBudgetMs = 3000
            if ($null -ne $req.windowBudgetMs) { $windowBudgetMs = [int]$req.windowBudgetMs }
            # 进度落盘 / 已知会卡窗口（任务单 06 · BUG-003）：以前只有一次性路径带，
            # 常驻路径也带上 —— 否则 foreground/taskbar 在常驻里卡住时，Node 说不出卡在谁身上。
            $progressPath = ""
            if ($null -ne $req.progressPath) { $progressPath = "$($req.progressPath)" }
            $skipPids = ""
            if ($null -ne $req.skipPids) {
                if ($req.skipPids -is [System.Array]) { $skipPids = ($req.skipPids -join ",") }
                else { $skipPids = "$($req.skipPids)" }
            }
            # 任务单 09 · M8：窗口级跳过（JSON 数组）。老请求没有这个字段 ⇒ 空串 ⇒ 仍按旧口径。
            $skipWindows = ""
            if ($null -ne $req.skipWindows) {
                if ($req.skipWindows -is [string]) { $skipWindows = "$($req.skipWindows)" }
                else { $skipWindows = (ConvertTo-Json -InputObject $req.skipWindows -Compress -Depth 5) }
            }
            # 2026-12-01 UIA loop：网页正文（Text）与 offscreen 元素的可配置放行。
            # 老请求没有这些字段 ⇒ 用 PS 默认值（mark/20/0），行为与改前一致。
            $offscreenMode = "mark"
            if ($null -ne $req.offscreenMode) { $offscreenMode = "$($req.offscreenMode)" }
            $textQuota = 20
            if ($null -ne $req.textQuota) { $textQuota = [int]$req.textQuota }
            $winHwnd = [int64]0
            if ($null -ne $req.winHwnd) { $winHwnd = [int64]$req.winHwnd }
            $stopOnMatch = "clickable"
            if ($null -ne $req.stopOnMatch) { $stopOnMatch = "$($req.stopOnMatch)" }
            # 2026-12-05（任务单 C）：点命中/浮层探针 + 事件订阅。老调用方不传这些字段
            # ⇒ 两个哨兵值/默认关，行为与任务单 A 完全一致。
            $pointX = -2147483648
            $pointY = -2147483648
            if ($null -ne $req.pointX) { $pointX = [int]$req.pointX }
            if ($null -ne $req.pointY) { $pointY = [int]$req.pointY }
            $watchEvents = $false
            if ($req.watch -eq $true) { $watchEvents = $true }
            elseif ($null -ne $req.watch -and $req.watch -isnot [bool] -and $req.watch.enabled -eq $true) { $watchEvents = $true }
            $meta = Invoke-CuUiaEnumeration -ElementsPath $req.elementsPath -Scope "$($req.scope)" -Find "$($req.find)" -BudgetMs $budgetMs -WindowBudgetMs $windowBudgetMs -ProgressPath $progressPath -SkipWindows $skipWindows -SkipPids $skipPids -OffscreenMode $offscreenMode -TextQuota $textQuota -WindowHwnd $winHwnd -StopOnMatch $stopOnMatch -PointX $pointX -PointY $pointY -WatchEvents:$watchEvents
            $out = [ordered]@{ ok = $true }
            foreach ($k in $meta.Keys) { $out[$k] = $meta[$k] }
            # 2026-12-05（任务单 A）：同一次请求顺带做点命中测试（UIA FromPoint，走 z 序），
            # 用来和元素矩形交叉核对"这一下落在哪个控件上、有没有被浮层盖住"。
            # 2026-12-05（任务单 C）：优先用枚举里已经算好的 pointProbe.atPoint（省一次调用）；
            # 没有就退回原来的单点查询。老调用方不传 pointX/pointY 就没有任何变化。
            if ($pointX -ne -2147483648 -and $pointY -ne -2147483648) {
                $pp = $null
                if ($out.Contains("pointProbe")) { $pp = $out["pointProbe"] }
                if ($null -ne $pp -and $null -ne $pp["atPoint"]) {
                    $out["atPoint"] = $pp["atPoint"]
                } else {
                    try {
                        $out["atPoint"] = Get-CuUiaAtPoint -X $pointX -Y $pointY
                    } catch {
                        $out["atPoint"] = $null
                    }
                }
            }
            Write-JsonFile $resPath $out
        }
    } catch {
        Write-JsonFile $resPath ([ordered]@{
            ok = $false; error = "$($_.Exception.GetType().Name): $($_.Exception.Message)"
        })
    } finally {
        Remove-Item -LiteralPath $reqPath -Force -ErrorAction SilentlyContinue
    }
}

[Console]::Out.WriteLine("READY")

# ── 事件驱动 + 心跳兜底 ────────────────────────────────────────────────────
$watcher = New-Object System.IO.FileSystemWatcher
$watcher.Path = (Resolve-Path $QueueDir).Path
$watcher.Filter = "req-*.json"
$watcher.NotifyFilter = [System.IO.NotifyFilters]::FileName
$watcher.EnableRaisingEvents = $true

$hb = Join-Path $QueueDir "heartbeat.txt"
$lastSeen = if (Test-Path $hb) { (Get-Item $hb).LastWriteTime } else { Get-Date }

# 启动补做：进程还没起来时写下的请求
Get-ChildItem -Path $QueueDir -Filter "req-*.json" -ErrorAction SilentlyContinue |
    Sort-Object Name | ForEach-Object { Invoke-OneRequest $_.FullName }

$stop = $false
try {
    while (-not $stop) {
        # WaitForChanged 会阻塞；给 500ms 超时以便定期查心跳 + 兜底扫队列（不能无限阻塞）
        $c = $watcher.WaitForChanged([System.IO.WatcherChangeTypes]::Created, 500)
        if (-not $c.TimedOut) {
            $p = Join-Path $QueueDir $c.Name
            # 文件可能还在写 —— 重试几次直到能读出来
            for ($i = 0; $i -lt 20; $i++) {
                if (-not (Test-Path $p)) { break }
                try { [void][System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8); break }
                catch { Start-Sleep -Milliseconds 25 }
            }
            # 可能已被下面的兜底扫描处理掉了 ⇒ 先确认文件还在
            if (Test-Path $p) { Invoke-OneRequest $p }
        }
        # ★ 2026-12-05（任务单 C 实测发现）：FileSystemWatcher 在"背靠背写请求"时会偶发
        #   丢 Created 事件 —— 连续写约 18 个请求后，req 文件留在队列里、常驻不处理，
        #   客户端只能等超时。每圈再扫一遍队列兜底，最迟 0.5s 内补做。
        Get-ChildItem -Path $QueueDir -Filter "req-*.json" -ErrorAction SilentlyContinue |
            Sort-Object Name | ForEach-Object {
                $pf = $_.FullName
                for ($k = 0; $k -lt 20; $k++) {
                    if (-not (Test-Path $pf)) { break }
                    try { [void][System.IO.File]::ReadAllText($pf, [System.Text.Encoding]::UTF8); break }
                    catch { Start-Sleep -Milliseconds 25 }
                }
                if (Test-Path $pf) { Invoke-OneRequest $pf }
            }
        # 心跳：父进程没了就自杀
        if (Test-Path $hb) {
            $t = (Get-Item $hb).LastWriteTime
            if ($t -gt $lastSeen) { $lastSeen = $t }
        }
        if (((Get-Date) - $lastSeen).TotalSeconds -gt $HeartbeatStaleSec) {
            [Console]::Out.WriteLine("BYE heartbeat-stale")
            $stop = $true
        }
    }
} finally {
    $watcher.EnableRaisingEvents = $false
    $watcher.Dispose()
}
