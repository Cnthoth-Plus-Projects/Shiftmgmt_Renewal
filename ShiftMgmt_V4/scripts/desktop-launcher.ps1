param(
    [Parameter(Mandatory)][string]$InstallRoot,
    [string]$DesktopDirectory = [Environment]::GetFolderPath('Desktop'),
    [switch]$NoBrowser,
    [switch]$RefreshOnly,
    [Guid]$HandoffSession = [Guid]::Empty
)

# A caller running PowerShell 7 can pass its module directories to Windows PowerShell 5.1.
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules') + [IO.Path]::PathSeparator + $env:PSModulePath
$ErrorActionPreference = 'Stop'
$base = [IO.Path]::GetFullPath($InstallRoot)
$wrapperRoot = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $wrapperRoot 'START.vbs'
$desktopArguments = '"' + $entry + '"'
if ($wrapperRoot -ine $base) { $desktopArguments += ' "' + $base + '"' }
$wscript = Join-Path $env:WINDIR 'System32\wscript.exe'
$powershell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$port = 8734
if ($env:SHIFTMGMT_PORT) {
    if (![int]::TryParse($env:SHIFTMGMT_PORT, [ref]$port) -or $port -lt 1 -or $port -gt 65535) { exit 1 }
}

function Read-Utf8Json([string]$File) {
    Get-Content -LiteralPath $File -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Find-RunningVersion {
    try {
        $config = Read-Utf8Json (Join-Path $base 'installation.json')
        $lock = Read-Utf8Json (Join-Path $config.dataRoot 'launcher.lock')
        $actualPort = $port
        if ($null -ne $lock.port) {
            if (![int]::TryParse([string]$lock.port, [ref]$actualPort) -or $actualPort -lt 1 -or $actualPort -gt 65535) { return }
        }
        $response = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $actualPort + "/api/health") -TimeoutSec 2 -MaximumRedirection 0
        $version = [string]$response.data.version
        if ($response.ok -ne $true -or $version -notmatch '^\d+\.\d+\.\d+$') { return }

        if (![IO.Path]::IsPathRooted($config.dataRoot) -or ![IO.Path]::IsPathRooted($response.data.dataDir)) { return }
        $dataRoot = [IO.Path]::GetFullPath($config.dataRoot)
        if ([IO.Path]::GetFullPath($response.data.dataDir) -ine $dataRoot) { return }

        $runtimeRoot = $base
        if ($version -ne $config.version) {
            if ([version]$version -le [version]$config.version) { return }
            $cache = $base + '-updates'
            $owner = Read-Utf8Json (Join-Path $cache 'owner.json')
            $active = Read-Utf8Json (Join-Path $cache 'active.json')
            if ($owner.schema -ne 1 -or $owner.installRoot -ine $base -or $active.schema -ne 1 -or $active.version -ne $version) { return }
            $runtimeRoot = Join-Path (Join-Path $cache 'versions') $version
            $manifestPath = Join-Path $runtimeRoot 'PACKAGE_MANIFEST.json'
            $manifest = Read-Utf8Json $manifestPath
            if ($manifest.version -ne $version -or $manifest.sourceCommit -cne $active.sourceCommit -or
                (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash -ine $active.manifestHash) { return }
        }

        if ($lock.pid -le 0) { return }
        $running = Get-Process -Id $lock.pid
        if ($running.Path -ine (Join-Path $runtimeRoot 'runtime\node.exe')) { return }
        if (!(Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $actualPort -State Listen -OwningProcess $lock.pid -ErrorAction SilentlyContinue)) { return }
        $version
    } catch {
        # A stopped service or an update still being activated uses the ordinary startup path.
    }
}

function Update-DesktopShortcut([string]$Version) {
    if (!$DesktopDirectory) { return }
    $installed = Read-Utf8Json (Join-Path $base 'installation.json')
    if ($installed.channel -eq 'test' -or [IO.Path]::GetFileName($base) -match '^ShiftMgmt_V4-Test(?:-|$)') { return }
    $linkPath = Join-Path $DesktopDirectory '교대근무관리 시스템.lnk'
    if (!(Test-Path -LiteralPath $linkPath -PathType Leaf)) { return }
    try {
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut($linkPath)
        if ($link.TargetPath -ine $wscript) { return }
        $baseEntry = '"' + (Join-Path $base 'START.vbs') + '"'
        $ownedCache = '^"' + [regex]::Escape($base + '-updates\versions\') + '\d+\.\d+\.\d+\\START\.vbs" "' + [regex]::Escape($base) + '"$'
        if ($link.Arguments -ine $desktopArguments -and $link.Arguments -ine $baseEntry -and $link.Arguments -inotmatch $ownedCache) { return }
        $runtimeRoot = $base
        if ($Version -ne (Read-Utf8Json (Join-Path $base 'installation.json')).version) {
            $runtimeRoot = Join-Path ($base + '-updates\versions') $Version
        }
        $newArguments = '"' + (Join-Path $runtimeRoot 'START.vbs') + '"'
        if ($runtimeRoot -ine $base) { $newArguments += ' "' + $base + '"' }
        $description = '교대근무관리 시스템 ' + $Version
        if ($link.Description -ne $description -or $link.Arguments -ine $newArguments) {
            $link.Arguments = $newArguments
            $link.WorkingDirectory = $runtimeRoot
            $link.IconLocation = (Join-Path $runtimeRoot 'dist\browser\web\assets\brand-app.ico') + ',0'
            $link.Description = $description
            $link.Save()
        }
    } catch {
        Write-Warning '바탕화면 바로가기의 버전 표시를 갱신하지 못했습니다.'
    }
}

if ($RefreshOnly) {
    $deadline = [DateTime]::UtcNow.AddSeconds(5)
    do {
        $runningVersion = Find-RunningVersion
        if ($runningVersion) { break }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    if (!$runningVersion) { exit 1 }
    Update-DesktopShortcut $runningVersion
    $runningVersion
    exit 0
}

$entryRoot = $base
if (Test-Path -LiteralPath (Join-Path $wrapperRoot 'installation.json') -PathType Leaf) { $entryRoot = $wrapperRoot }
$windowScript = Join-Path $entryRoot 'scripts\start-window.ps1'
$arguments = @('-NoLogo', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $windowScript + '"'))
if ($NoBrowser) { $arguments += '-NoBrowser' }
if ($HandoffSession -ne [Guid]::Empty) { $arguments += @('-HandoffSession', $HandoffSession.ToString()) }
$window = Start-Process -FilePath $powershell -ArgumentList $arguments -WorkingDirectory $base -WindowStyle Hidden -PassThru
if ($HandoffSession -ne [Guid]::Empty) {
    # The updating process checks the new window's progress file.
    exit 0
}
$deadline = [DateTime]::UtcNow.AddMinutes(3)
while (!$window.HasExited -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 800
    $runningVersion = Find-RunningVersion
    if ($runningVersion) {
        Update-DesktopShortcut $runningVersion
        exit 0
    }
}
