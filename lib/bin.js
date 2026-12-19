/**
 * Windows 回收站桥接。
 *
 * Node 没有「移动到回收站」的内置 API，SHFileOperation 也不在标准库里，
 * 所以这里只做一件事：把一段**固定的** PowerShell 脚本用 -EncodedCommand 交给
 * powershell.exe 执行，请求参数走环境变量（base64 里套 UTF-8 JSON）。
 *
 * 安全要点：
 *   · 脚本本身是常量，任何来自请求的字符串都不会被拼进脚本文本；
 *   · execFile 不经过 shell，不存在命令行注入；
 *   · 参数走环境变量而不是标准输入，避免控制台代码页把中文路径读坏；
 *   · 回包是 `DSB:<base64>`，Node 侧只认这一行，脚本的其它输出不会污染结果。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 用绝对路径调 PowerShell，而不是让它走 PATH 解析。
 *
 * `powershell.exe` 如果只写文件名，理论上会被 PATH 里靠前的同名程序劫持
 * （比如用户在某个项目目录里放了一个假的 powershell.exe）。这里直接钉死系统路径，
 * 取不到才退回裸名字。
 */
function powershellPath() {
  const root = typeof process.env.SystemRoot === 'string' && process.env.SystemRoot.trim() !== ''
    ? process.env.SystemRoot.trim()
    : 'C:\\Windows'
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

// 只认系统目录下的绝对路径。找不到就报错，绝不退回按名字查找——
// 否则一个被污染的 PATH 就能让插件去执行别处的 powershell.exe。
const POWERSHELL = existsSync(powershellPath()) ? powershellPath() : null

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'

function Reply($obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 8
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
  [Console]::Out.Write('DSB:' + $b64)
  exit 0
}

try {
  $raw = $env:DSH_BIN_REQ
  $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($raw))
  $req = $json | ConvertFrom-Json
} catch {
  Reply @{ ok = $false; code = 'BAD_REQUEST'; error = $($_.Exception.Message) }
}

$op = [string]$req.op

# ── probe：判断某个路径能不能安全地放进回收站 ──────────────────────────
if ($op -eq 'probe') {
  $p = [string]$req.path
  if (-not (Test-Path -LiteralPath $p)) { Reply @{ ok = $false; code = 'NOT_FOUND' } }

  $item = Get-Item -LiteralPath $p -Force
  $isDir = [bool]$item.PSIsContainer
  $bytes = [int64]0
  if ($isDir) {
    $files = @(Get-ChildItem -LiteralPath $p -Recurse -Force -File -ErrorAction SilentlyContinue)
    if ($files.Count -gt 0) { $bytes = [int64](($files | Measure-Object -Property Length -Sum).Sum) }
  } else {
    $bytes = [int64]$item.Length
  }

  $full = (Resolve-Path -LiteralPath $p).Path
  $root = [System.IO.Path]::GetPathRoot($full)
  $letter = $root.Substring(0, 1)

  # 文件系统和磁盘类型：DriveInfo 是普通 .NET 调用（约 200ms 含进程启动），
  # 而原来的 Get-Volume / CIM 查询要 1 秒左右——这是 probe 之前慢的主因。
  $fs = ''
  $driveType = ''
  try {
    $drive = [System.IO.DriveInfo]::new($letter + ':')
    $fs = [string]$drive.DriveFormat
    $driveType = [string]$drive.DriveType
  } catch {
    $drive = $null
  }

  # 卷 GUID：mountvol 直接列挂载点（约 10ms），同样比 CIM 查询快。
  $uid = ''
  try {
    $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
    $mv = & (Join-Path $sysRoot 'System32\mountvol.exe') ($letter + ':') /L 2>$null | Select-Object -First 1
    if ($mv) { $uid = ([string]$mv).Trim() }
  } catch {
    $uid = ''
  }

  $key = ''
  if ($uid -match '(\{[0-9a-fA-F\-]+\})') { $key = $matches[1].ToLower() }

  $capMB = 0
  $nuke = 0
  $known = $false
  $bases = @()
  if ($key -ne '') { $bases += ('HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume\' + $key) }
  $bases += 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket'
  foreach ($base in $bases) {
    if (-not (Test-Path $base)) { continue }
    $props = Get-ItemProperty -Path $base -ErrorAction SilentlyContinue
    if ($null -eq $props) { continue }
    $names = @($props.PSObject.Properties.Name)
    if ($names -contains 'NukeOnDelete') { $nuke = [int]$props.NukeOnDelete }
    if ($names -contains 'MaxCapacity') { $capMB = [int]$props.MaxCapacity; $known = $true; break }
  }

  Reply @{
    ok = $true
    isDir = $isDir
    bytes = $bytes
    volume = $letter
    fs = $fs
    driveType = $driveType
    capacityMB = $capMB
    nukeOnDelete = $nuke
    quotaKnown = $known
  }
}

# ── recycle：把给定的路径放进回收站 ────────────────────────────────────
if ($op -eq 'recycle') {
  Add-Type -AssemblyName Microsoft.VisualBasic
  $results = @()
  foreach ($rawPath in @($req.paths)) {
    $p = [string]$rawPath
    try {
      if (-not (Test-Path -LiteralPath $p)) {
        $results += @{ path = $p; ok = $false; code = 'NOT_FOUND' }
        continue
      }
      $it = Get-Item -LiteralPath $p -Force
      if ($it.PSIsContainer) {
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
      } else {
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
      }
      $gone = -not (Test-Path -LiteralPath $p)
      $results += @{ path = $p; ok = $gone }
    } catch {
      $results += @{ path = $p; ok = $false; error = $($_.Exception.Message) }
    }
  }
  Reply @{ ok = $true; results = @($results) }
}

# ── restore：把回收站里的某项还原回原位置 ──────────────────────────────
if ($op -eq 'restore') {
  $shell = New-Object -ComObject Shell.Application
  $bin = $shell.Namespace(10)
  if ($null -eq $bin) { Reply @{ ok = $false; code = 'BIN_UNAVAILABLE' } }

  $name = [string]$req.name
  $location = [string]$req.location
  $wantPhysical = [string]$req.physical
  $items = $bin.Items()
  $hit = $null
  $nameMatches = @()

  for ($i = 0; $i -lt $items.Count; $i++) {
    $it = $items.Item($i)
    if ($wantPhysical -ne '') {
      $phys = ''
      try { $phys = [string]$it.Path } catch { $phys = '' }
      if ($phys -ne $wantPhysical) { continue }
      $hit = $it
      break
    }
    if ([string]$it.Name -ne $name) { continue }
    $nameMatches += $it
    $orig = [string]$bin.GetDetailsOf($it, 1)
    if ($orig -eq $location) { $hit = $it; break }
  }
  if ($null -eq $hit -and $nameMatches.Count -eq 1) { $hit = $nameMatches[0] }
  if ($null -eq $hit) {
    $reason = $(if ($nameMatches.Count -gt 1) {
      '回收站里有多份同名条目，无法确定是哪一份'
    } else {
      '回收站里找不到这个条目（可能已被清空或手动还原）'
    })
    Reply @{ ok = $false; code = 'NOT_IN_BIN'; reason = $reason }
  }

  $verbs = $hit.Verbs()
  $done = $false
  $failure = ''
  for ($j = 0; $j -lt $verbs.Count; $j++) {
    $label = ([string]$verbs.Item($j).Name) -replace '&', ''
    if ($label -match '(还原|復元|Restore|복원)') {
      try {
        $verbs.Item($j).DoIt()
        $done = $true
      } catch {
        $failure = "$($_.Exception.Message)"
      }
      break
    }
  }
  Start-Sleep -Milliseconds 600
  if ($done) {
    Reply @{ ok = $true; code = 'OK' }
  } elseif ($failure -ne '') {
    Reply @{ ok = $false; code = 'RESTORE_FAILED'; reason = $failure }
  } else {
    Reply @{ ok = $false; code = 'NO_RESTORE_VERB'; reason = '系统没有提供「还原」动作（界面语言可能不受支持）' }
  }
}

# ── bin-list：列出回收站条目（可按原位置过滤）────────────────────────────
if ($op -eq 'bin-list') {
  $shell = New-Object -ComObject Shell.Application
  $bin = $shell.Namespace(10)
  if ($null -eq $bin) { Reply @{ ok = $false; code = 'BIN_UNAVAILABLE' } }

  $roots = @()
  foreach ($rawRoot in @($req.roots)) {
    $text = [string]$rawRoot
    if ($text -eq '') { continue }
    try { $roots += ([System.IO.Path]::GetFullPath($text)).TrimEnd('\') } catch { }
  }

  $rows = @()
  $items = $bin.Items()
  for ($i = 0; $i -lt $items.Count; $i++) {
    $it = $items.Item($i)
    $name = [string]$it.Name
    $orig = [string]$bin.GetDetailsOf($it, 1)
    if ($name -eq '' -or $orig -eq '') { continue }
    $full = ''
    try { $full = [System.IO.Path]::GetFullPath((Join-Path $orig $name)) } catch { continue }

    $matched = $false
    if ($roots.Count -eq 0) {
      $matched = $true
    } else {
      foreach ($root in $roots) {
        if ($full -ieq $root -or $full.StartsWith($root + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
          $matched = $true
          break
        }
      }
    }
    if (-not $matched) { continue }

    $hasRestore = $false
    try {
      $verbs = $it.Verbs()
      for ($j = 0; $j -lt $verbs.Count; $j++) {
        $label = ([string]$verbs.Item($j).Name) -replace '&', ''
        if ($label -match '(还原|復元|Restore|복원)') { $hasRestore = $true; break }
      }
    } catch { $hasRestore = $false }

    $isFolder = $false
    try { $isFolder = [bool]$it.IsFolder } catch { $isFolder = $false }
    $size = [int64]0
    try { $size = [int64]$it.Size } catch { $size = 0 }
    $deleted = ''
    try { $deleted = [string]$bin.GetDetailsOf($it, 2) } catch { $deleted = '' }
    $physical = ''
    try { $physical = [string]$it.Path } catch { $physical = '' }

    $rows += @{
      name = $name
      location = $orig
      path = $full
      isFolder = $isFolder
      size = $size
      hasRestore = $hasRestore
      deleted = $deleted
      physical = $physical
    }
  }

  Reply @{ ok = $true; items = @($rows) }
}

# ── bin-watch-dirs：找出当前用户在各卷上的回收站目录，供宿主监听 ─────────
if ($op -eq 'bin-watch-dirs') {
  $sid = ''
  try { $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value } catch { $sid = '' }
  $dirs = @()
  if ($sid -ne '') {
    foreach ($raw in @($req.roots)) {
      $text = [string]$raw
      if ($text -eq '') { continue }
      try {
        $driveRoot = [System.IO.Path]::GetPathRoot([System.IO.Path]::GetFullPath($text))
        if ($driveRoot -eq '') { continue }
        $dir = Join-Path (Join-Path $driveRoot '$Recycle.Bin') $sid
        if ((Test-Path -LiteralPath $dir) -and -not ($dirs -contains $dir)) { $dirs += $dir }
      } catch { }
    }
  }
  Reply @{ ok = ($sid -ne ''); sid = $sid; dirs = @($dirs) }
}

# ── open：在资源管理器里打开一个目录 ──────────────────────────────────
# 只发一个 Explore 就回 ok 是不可靠的：窗口没起来也会报成功。
# 这里做完之后**真的去数窗口**，确认确实有一个资源管理器窗口停在这个目录上，
# 才回 ok；否则回 NO_WINDOW，让界面如实显示失败。
function Test-FolderWindow([string]$target) {
  try {
    $shell = New-Object -ComObject Shell.Application
    foreach ($w in @($shell.Windows())) {
      try {
        if ([string]$w.Document.Folder.Self.Path -eq $target) { return $true }
      } catch { }
    }
  } catch { }
  return $false
}

if ($op -eq 'open') {
  $p = [string]$req.path
  if (-not (Test-Path -LiteralPath $p)) { Reply @{ ok = $false; code = 'NOT_FOUND' } }

  $opened = $false
  try {
    $shell = New-Object -ComObject Shell.Application
    $shell.Explore($p)
  } catch { }

  for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Milliseconds 200
    if (Test-FolderWindow $p) { $opened = $true; break }
  }
  if (-not $opened) {
    try { Start-Process -FilePath 'explorer.exe' -ArgumentList $p | Out-Null } catch { }
    for ($i = 0; $i -lt 6; $i++) {
      Start-Sleep -Milliseconds 200
      if (Test-FolderWindow $p) { $opened = $true; break }
    }
  }
  Reply @{ ok = $opened; code = $(if ($opened) { 'OK' } else { 'NO_WINDOW' }) }
}

# ── open-bin：打开 Windows 系统回收站 ─────────────────────────────────
if ($op -eq 'open-bin') {
  $opened = $false
  try {
    Start-Process -FilePath 'explorer.exe' -ArgumentList 'shell:RecycleBinFolder' | Out-Null
    $opened = $true
  } catch {
    try {
      $shell = New-Object -ComObject Shell.Application
      $shell.Explore('shell:RecycleBinFolder')
      $opened = $true
    } catch {
      $opened = $false
    }
  }
  Reply @{ ok = $opened; code = $(if ($opened) { 'OK' } else { 'OPEN_FAILED' }) }
}

Reply @{ ok = $false; code = 'UNKNOWN_OP'; op = $op }
`

/** UTF-16LE base64，powershell.exe 的 -EncodedCommand 只接受这种编码。 */
const ENCODED_SCRIPT = Buffer.from(SCRIPT, 'utf16le').toString('base64')

/**
 * 一次调用最多搬多少个路径。
 *
 * 请求 JSON 要经过环境变量传给子进程，而 Windows 单个环境变量有长度上限
 * （约 32 KB）。一个会话带几百个附件时会超，所以分批。
 */
const MAX_PATHS_PER_CALL = 40

/**
 * 调用一次回收站操作。
 * @param {'probe'|'recycle'|'restore'|'bin-list'|'bin-watch-dirs'|'open'|'open-bin'} op
 * @param {Record<string, unknown>} payload 会被 JSON 序列化后交给脚本
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<Record<string, any>>} 永远是对象；失败时带 ok:false
 */
export async function callBin(op, payload = {}, options = {}) {
  // 路径太多就分批，逐批执行后合并结果。
  const paths = payload.paths
  if (op === 'recycle' && Array.isArray(paths) && paths.length > MAX_PATHS_PER_CALL) {
    const merged = []
    for (let i = 0; i < paths.length; i += MAX_PATHS_PER_CALL) {
      const batch = paths.slice(i, i + MAX_PATHS_PER_CALL)
      const result = await callBin(op, { ...payload, paths: batch }, options)
      if (!result || result.ok !== true) return result
      if (Array.isArray(result.results)) merged.push(...result.results)
    }
    return { ok: true, results: merged }
  }

  if (POWERSHELL === null) {
    return { ok: false, code: 'POWERSHELL_MISSING', error: '找不到系统自带的 Windows PowerShell（' + powershellPath() + '）' }
  }

  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 60000
  const request = Buffer.from(JSON.stringify({ op, ...payload }), 'utf8').toString('base64')

  return new Promise((resolve) => {
    execFile(
      POWERSHELL,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED_SCRIPT],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, DSH_BIN_REQ: request },
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            code: 'PS_FAILED',
            error: String((error && error.message) || error),
            stderr: String(stderr || '').slice(0, 400),
          })
          return
        }
        const line = String(stdout || '')
          .split(/\r?\n/)
          .map((row) => row.trim())
          .filter((row) => row.startsWith('DSB:'))
          .pop()
        if (!line) {
          resolve({ ok: false, code: 'NO_REPLY', raw: String(stdout || '').slice(0, 300) })
          return
        }
        try {
          const text = Buffer.from(line.slice(4), 'base64').toString('utf8')
          resolve(JSON.parse(text))
        } catch (error2) {
          resolve({ ok: false, code: 'BAD_REPLY', error: String((error2 && error2.message) || error2) })
        }
      },
    )
  })
}
