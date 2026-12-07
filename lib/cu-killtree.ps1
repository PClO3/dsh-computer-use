<#
  cu-killtree.ps1 — 列出 rootPid 的全部子孙进程（Windows），供 Node 侧按 pid 补杀。

  为什么要单独一个脚本：
    Node 只握有"直接子进程"的句柄。超时只 kill 直接子进程会留下孙进程——最典型的
    就是 cu-probe.py 里的 `subprocess.run(["powershell.exe", ...])`：python 一死，
    那个 powershell 继续挂在 UIA 上，而且每次超时留一批。
    `taskkill /PID x /T /F` 是官方树杀手段，但在受限令牌/沙箱里会被拒
    （本机实测：ERROR: Access denied），所以必须有一条**不依赖 taskkill** 的枚举路，
    自己按 pid 逐个补杀。

  两条枚举路（先走便宜、标准的；不行再走不碰 RPC 的）：
    1) Win32_Process（CIM/WMI）—— 正常桌面环境可用；只 SELECT 两列，不拉全表。
    2) ntdll!NtQuerySystemInformation(SystemProcessInformation) —— 不碰 WMI/RPC，
       受限令牌下也能用（本机实测：CIM 报"拒绝访问"，这条能列出全部进程）。

  输出：写到 -OutPath 的 UTF-8(无 BOM) JSON，**失败也写**（Node 侧只看文件，不看退出码）：
    {"ok":true,"method":"cim"|"nt","rootPid":123,"descendants":[456,789],"error":null}
    {"ok":false,"method":null,"rootPid":123,"descendants":[],"error":"..."}

  约定：
    · descendants 是**广度优先**顺序（父在子前）；Node 侧会反转后逐个杀 ⇒ 深的先死。
    · 进程在扫描前已退出 ⇒ ok:true + 空数组（不是错误）。
    · 本脚本永不向 stdout 打印内容（Node 用 stdio:ignore 起它）。
#>
param(
  [int]$RootPid = 0,
  [string]$OutPath = ""
)

$ErrorActionPreference = 'Stop'

function Write-Result($obj) {
  try {
    $json = $obj | ConvertTo-Json -Depth 6 -Compress
  } catch {
    $json = '{"ok":false,"method":null,"descendants":[],"error":"json-serialize-failed"}'
  }
  try {
    if ($OutPath -ne "") {
      $dir = Split-Path -Parent $OutPath
      if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
      }
      # 无 BOM：Node 侧用 JSON.parse 读，BOM 会让它当场报错
      [System.IO.File]::WriteAllText($OutPath, $json, (New-Object System.Text.UTF8Encoding($false)))
    }
  } catch { }
}

# 亲子表 → 从根出发做 BFS，返回后代 pid（父在子前）
function Expand-Descendants($kids, [int]$root) {
  $out = New-Object System.Collections.ArrayList
  $seen = @{}
  $q = New-Object System.Collections.Queue
  $q.Enqueue($root)
  while ($q.Count -gt 0) {
    $cur = [int]$q.Dequeue()
    if ($kids.ContainsKey($cur)) {
      foreach ($k in $kids[$cur]) {
        $ki = [int]$k
        if (-not $seen.ContainsKey($ki)) {
          $seen[$ki] = 1
          [void]$out.Add($ki)
          $q.Enqueue($ki)
        }
      }
    }
  }
  return $out
}

if ($RootPid -le 0) {
  Write-Result @{ ok = $false; method = $null; rootPid = $RootPid; descendants = @(); error = "bad-root-pid" }
  exit 0
}

# ── 路 1：CIM / WMI（正常环境可用；受限令牌下会"拒绝访问"）───────────────────
$cimErr = $null
try {
  # ⚠️ 只能给 -Query：-ClassName 与 -Query 一起用会 "Unable to resolve the parameter set name"
  $rows = Get-CimInstance -Query "SELECT ProcessId,ParentProcessId FROM Win32_Process" -ErrorAction Stop
  $kids = @{}
  foreach ($r in $rows) {
    $pp = [int]$r.ParentProcessId
    $cp = [int]$r.ProcessId
    if (-not $kids.ContainsKey($pp)) { $kids[$pp] = New-Object System.Collections.ArrayList }
    [void]$kids[$pp].Add($cp)
  }
  $d = Expand-Descendants $kids $RootPid
  Write-Result @{ ok = $true; method = "cim"; rootPid = $RootPid; descendants = @($d); error = $null }
  exit 0
} catch {
  $cimErr = [string]$_.Exception.Message
}

# ── 路 2：NtQuerySystemInformation（不依赖 WMI/RPC）──────────────────────────
try {
  $cs = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class CuProcEnum {
  [DllImport("ntdll.dll")]
  static extern int NtQuerySystemInformation(int cls, IntPtr buf, int len, out int ret);

  [StructLayout(LayoutKind.Sequential)]
  struct USTR { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }

  // 与 winternl.h 的 SYSTEM_PROCESS_INFORMATION 前缀一致；只用前两个 pid 字段，
  // 但字段顺序/大小必须完全对上，否则偏移错位会读出垃圾（写错过一次：AccessViolation）。
  [StructLayout(LayoutKind.Sequential)]
  struct SPI {
    public uint NextEntryOffset;
    public uint NumberOfThreads;
    public long WorkingSetPrivateSize;
    public uint HardFaultCount;
    public uint NumberOfThreadsHighWatermark;
    public ulong CycleTime;
    public long CreateTime;
    public long UserTime;
    public long KernelTime;
    public USTR ImageName;
    public int BasePriority;
    public IntPtr UniqueProcessId;
    public IntPtr InheritedFromUniqueProcessId;
  }

  // 返回 "pid,ppid\n" 文本；失败返回 "ERR ..." 开头的一行
  public static string Dump() {
    int len = 1 << 20;
    for (int tries = 0; tries < 8; tries++) {
      IntPtr buf = Marshal.AllocHGlobal(len);
      int ret;
      int st = NtQuerySystemInformation(5, buf, len, out ret);
      if (st == unchecked((int)0xC0000004)) { Marshal.FreeHGlobal(buf); len *= 2; continue; }  // STATUS_INFO_LENGTH_MISMATCH
      if (st != 0) { Marshal.FreeHGlobal(buf); return "ERR NTSTATUS 0x" + st.ToString("X8"); }
      var sb = new System.Text.StringBuilder(1 << 16);
      IntPtr cur = buf;
      while (true) {
        SPI s = (SPI)Marshal.PtrToStructure(cur, typeof(SPI));
        sb.Append(s.UniqueProcessId.ToInt64()).Append(',').Append(s.InheritedFromUniqueProcessId.ToInt64()).Append('\n');
        if (s.NextEntryOffset == 0) break;
        cur = new IntPtr(cur.ToInt64() + s.NextEntryOffset);
      }
      Marshal.FreeHGlobal(buf);
      return sb.ToString();
    }
    return "ERR buffer-too-small";
  }
}
'@
  Add-Type -TypeDefinition $cs -ErrorAction Stop
  $dump = [CuProcEnum]::Dump()
  if ($dump -like 'ERR*') { throw $dump }

  $kids = @{}
  foreach ($ln in ($dump -split "`n")) {
    if ($ln -eq '') { continue }
    $p = $ln.Split(',')
    if ($p.Count -ne 2) { continue }
    $cp = 0; $pp = 0
    if (-not [int]::TryParse($p[0], [ref]$cp)) { continue }
    if (-not [int]::TryParse($p[1], [ref]$pp)) { continue }
    if (-not $kids.ContainsKey($pp)) { $kids[$pp] = New-Object System.Collections.ArrayList }
    [void]$kids[$pp].Add($cp)
  }
  $d = Expand-Descendants $kids $RootPid
  Write-Result @{ ok = $true; method = "nt"; rootPid = $RootPid; descendants = @($d); error = $null }
  exit 0
} catch {
  $ntErr = [string]$_.Exception.Message
  Write-Result @{ ok = $false; method = $null; rootPid = $RootPid; descendants = @(); error = ("cim: " + $cimErr + " | nt: " + $ntErr) }
  exit 0
}
