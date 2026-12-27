param(
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'Programs\ShiftMgmt_V4'),
    [string]$DataRoot = (Join-Path $env:LOCALAPPDATA 'ShiftMgmt_V4'),
    [string]$DesktopDirectory = [Environment]::GetFolderPath('Desktop'),
    [switch]$TestMode,
    [switch]$Launch
)
# A caller running PowerShell 7 can pass its module directories to Windows PowerShell 5.1.
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules') + [IO.Path]::PathSeparator + $env:PSModulePath
$ErrorActionPreference = 'Stop'

# Keep ordinary absolute paths for Node, shortcuts and installation.json.
function Get-NormalPath([string]$Value) {
    $Value = $Value.Replace('/', '\')
    if ($Value.StartsWith('\\?\UNC\', [StringComparison]::OrdinalIgnoreCase)) { $Value = '\\' + $Value.Substring(8) }
    elseif ($Value.StartsWith('\\?\')) { $Value = $Value.Substring(4) }
    $full = [IO.Path]::GetFullPath($Value)
    if ($full.Length -gt [IO.Path]::GetPathRoot($full).Length) { return $full.TrimEnd('\') }
    return $full
}

# Extended Win32 paths require backslashes, including inside manifest member names.
function Get-IoPath([string]$FullPath) {
    if ($FullPath.StartsWith('\\')) { return '\\?\UNC\' + $FullPath.Substring(2) }
    return '\\?\' + $FullPath
}

# WScript uses ordinary shell paths. Use an existing short folder name when necessary.
function Get-ShellDirectory([string]$Folder, [string]$LongestMember) {
    if ([IO.Path]::Combine($Folder, $LongestMember).Length -lt 260) { return $Folder }
    $filesystem = New-Object -ComObject Scripting.FileSystemObject
    $short = Get-NormalPath ($filesystem.GetFolder((Get-IoPath $Folder)).ShortPath)
    if ([IO.Path]::Combine($short, $LongestMember).Length -ge 260) {
        throw "Windows 바로가기가 이 위치를 열 수 없습니다. 폴더를 더 짧은 위치로 선택한 다음 INSTALL.cmd를 다시 실행해 주세요. 위치: $Folder"
    }
    return $short
}

function Stop-TestInstallConflict([string]$Existing) {
    throw ("기존 시험판을 보존하기 위해 설치를 멈췄습니다. 시험판은 자동 업데이트되지 않습니다." +
        [Environment]::NewLine + "확인할 위치: " + $Existing +
        [Environment]::NewLine + "1. 기존 시험판에서 JSON 백업을 따로 보관하고 프로그램을 종료하세요." +
        [Environment]::NewLine + "2. 압축을 푼 폴더의 설치안내.txt에서 시험판 교체 방법을 확인하세요." +
        [Environment]::NewLine + "3. 기존 시험판 폴더와 테스트 바로가기를 보관한 뒤 새 INSTALL.cmd를 실행하세요. 정식판 폴더는 옮기지 마세요.")
}

$stage = $null
$temporaryNode = $null
$committed = $false
try {
    $packageRoot = Get-NormalPath ([IO.Path]::GetDirectoryName($PSScriptRoot))
    $manifest = [IO.File]::ReadAllText([IO.Path]::Combine((Get-IoPath $packageRoot), 'PACKAGE_MANIFEST.json')) | ConvertFrom-Json
    if ($manifest.channel -eq 'test') { $TestMode = $true }
    if ($TestMode -and !$PSBoundParameters.ContainsKey('InstallRoot')) {
        $InstallRoot = Join-Path $env:LOCALAPPDATA 'Programs\ShiftMgmt_V4-Test'
    }
    if ([IO.Path]::GetFileName($InstallRoot.TrimEnd('\')) -match '^ShiftMgmt_V4-Test(?:-|$)') { $TestMode = $true }
    if ($TestMode) {
        $isolated = (Get-NormalPath $InstallRoot) + '-test-data'
        if ($PSBoundParameters.ContainsKey('DataRoot') -and (Get-NormalPath $DataRoot) -ine $isolated) {
            throw '시험판은 운영 자료와 연결할 수 없습니다. DataRoot를 지정하지 말고 다시 설치하세요.'
        }
        $DataRoot = $isolated
    }
    $InstallRoot = Get-NormalPath $InstallRoot
    $DataRoot = Get-NormalPath $DataRoot
    $DesktopDirectory = Get-NormalPath $DesktopDirectory
    $sourceIo = Get-IoPath $packageRoot
    $targetIo = Get-IoPath $InstallRoot
    $dataIo = Get-IoPath $DataRoot
    if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -and $env:PROCESSOR_ARCHITEW6432 -ne 'AMD64') { throw 'Windows 64비트 PC에서 설치해 주세요.' }
    if ($TestMode -and ((Test-Path -LiteralPath $targetIo) -or (Test-Path -LiteralPath $dataIo))) {
        Stop-TestInstallConflict ($InstallRoot + " / " + $DataRoot)
    }
    if ((Test-Path -LiteralPath $targetIo) -or (Test-Path -LiteralPath $dataIo)) { throw '기존 프로그램 또는 자료 폴더가 있습니다. 바탕 화면의 교대근무관리 시스템을 종료한 뒤 바로가기를 다시 열면 업데이트합니다. 자료 폴더는 그대로 보관해 주세요.' }
    if ($InstallRoot.StartsWith($packageRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or $packageRoot.StartsWith($InstallRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or $InstallRoot -eq $packageRoot) { throw '압축을 푼 폴더와 설치 폴더는 서로 다른 위치여야 합니다.' }
    if ($DataRoot -eq $InstallRoot -or $DataRoot.StartsWith($InstallRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or $InstallRoot.StartsWith($DataRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw '프로그램과 자료 폴더는 분리해 주세요.' }
    if (![IO.Directory]::Exists((Get-IoPath $DesktopDirectory))) { throw '바로가기를 만들 바탕 화면 폴더가 없습니다.' }
    $shortcutName = if ($TestMode) { '교대근무관리 시스템 테스트.lnk' } else { '교대근무관리 시스템.lnk' }
    $shortcutPath = [IO.Path]::Combine((Get-ShellDirectory $DesktopDirectory $shortcutName), $shortcutName)
    if ($TestMode -and (Test-Path -LiteralPath $shortcutPath)) { Stop-TestInstallConflict $shortcutPath }
    if (Test-Path -LiteralPath $shortcutPath) { throw '같은 이름의 바로가기가 있습니다. 기존 바로가기를 먼저 확인해 주세요.' }

    $nodeEntries = @($manifest.files | Where-Object { $_.path -ceq 'runtime/node.exe' })
    $node = [IO.Path]::Combine($packageRoot, 'runtime\node.exe')
    if ($node.Length -ge 260) {
        # PowerShell 5.1 can read a long executable path but cannot start a process there.
        $name = 'shiftmgmt-' + [Guid]::NewGuid().ToString('N') + '.exe'
        $tempDir = Get-ShellDirectory (Get-NormalPath ([IO.Path]::GetTempPath())) $name
        $copy = [IO.Path]::Combine($tempDir, $name)
        [IO.File]::Copy((Get-IoPath $node), $copy)
        $temporaryNode = $copy
        $node = $copy
    }
    if ($nodeEntries.Count -ne 1 -or (Get-FileHash -LiteralPath (Get-IoPath $node) -Algorithm SHA256).Hash -ine $nodeEntries[0].sha256) { throw '포함된 실행 파일이 손상되었습니다. ZIP을 다시 받아 주세요.' }
    $verifier = [IO.Path]::Combine($packageRoot, 'scripts\verify-windows-package.mjs')
    Write-Host ('[1/3] 버전 ' + $manifest.version + ' 설치 파일을 확인하고 있습니다.')
    & $node $verifier $packageRoot
    if ($LASTEXITCODE -ne 0) { throw '설치 파일 검사에 실패했습니다. ZIP을 다시 받아 주세요.' }

    $parent = [IO.Path]::GetDirectoryName($InstallRoot)
    $stageName = '.shiftmgmt-install-' + [Guid]::NewGuid().ToString('N')
    $newStage = [IO.Path]::Combine($parent, $stageName)
    $stageIo = Get-IoPath $newStage
    [IO.Directory]::CreateDirectory($stageIo) | Out-Null
    $stage = $newStage
    $total = $manifest.files.Count
    Write-Host ("[2/3] 프로그램 파일 $total 개를 복사합니다. 이 창을 열어 두세요.")
    $copied = 0
    foreach ($item in $manifest.files) {
        $relative = $item.path.Replace('/', '\')
        $destination = [IO.Path]::Combine($stageIo, $relative)
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination)) | Out-Null
        [IO.File]::Copy([IO.Path]::Combine($sourceIo, $relative), $destination)
        $copied++
        if ($copied % 200 -eq 0 -or $copied -eq $total) { Write-Host ("  {0}% ({1}/{2})" -f [int](100 * $copied / $total),$copied,$total) }
    }
    [IO.File]::Copy([IO.Path]::Combine($sourceIo, 'PACKAGE_MANIFEST.json'), [IO.Path]::Combine($stageIo, 'PACKAGE_MANIFEST.json'))
    Write-Host '[3/3] 복사한 파일을 검사하고 바탕 화면 바로가기를 만듭니다.'
    & $node $verifier $stage
    if ($LASTEXITCODE -ne 0) { throw '복사한 설치 파일 검사에 실패했습니다.' }
    $info = @{ version = $manifest.version; dataRoot = $DataRoot }
    if ($TestMode) { $info.channel = 'test' }
    $config = $info | ConvertTo-Json
    [IO.File]::WriteAllText([IO.Path]::Combine($stageIo, 'installation.json'), $config, (New-Object Text.UTF8Encoding($false)))
    if ((Test-Path -LiteralPath $targetIo) -or (Test-Path -LiteralPath $dataIo)) { throw '설치 중 기존 설치 또는 자료 폴더가 생겼습니다. 덮어쓰지 않았습니다.' }
    [IO.Directory]::Move($stageIo, $targetIo)
    $committed = $true

    $icon = 'dist\browser\web\assets\brand-app.ico'
    $launcherRoot = Get-ShellDirectory $InstallRoot $icon
    $startScript = [IO.Path]::Combine($launcherRoot, 'START.vbs')
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
    $shortcut.Arguments = '"' + $startScript + '"'
    $shortcut.WorkingDirectory = $launcherRoot
    $shortcut.IconLocation = [IO.Path]::Combine($launcherRoot, $icon) + ',0'
    $shortcut.Description = '교대근무관리 시스템 ' + $manifest.version
    if ($TestMode) { $shortcut.Description += ' 시험판 · 별도 연습 자료' }
    $shortcut.Save()
    Write-Host ('설치 완료: ' + $InstallRoot)
    if ($TestMode) { Write-Host '바탕 화면의 교대근무관리 시스템 테스트 바로가기를 실행하세요. 시험판은 별도 연습 자료를 사용합니다.' }
    else { Write-Host '바탕 화면의 교대근무관리 시스템 바로가기를 실행해 주세요.' }
    Write-Host '최초 로그인 정보가 있으면 시작 창의 안내 버튼에서 확인할 수 있습니다. 로그인 후 비밀번호를 변경해 주세요.'
    Write-Host ('자료는 처음 실행할 때 생성됩니다: ' + $DataRoot)
    if ($Launch) {
        Write-Host '설치가 완료되어 교대근무관리 시스템을 엽니다.'
        Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('"' + $startScript + '"') -WorkingDirectory $launcherRoot -WindowStyle Hidden
    }
    exit 0
} catch {
    Write-Host ('설치하지 못했습니다. ' + $_.Exception.Message)
    if ($committed) { Write-Host ('프로그램 파일은 복사되었습니다. START.cmd로 실행할 수 있습니다: ' + $InstallRoot) }
    exit 1
} finally {
    if ($stage -and $stage -eq [IO.Path]::Combine($parent, $stageName) -and [IO.Directory]::Exists($stageIo)) {
        # File.Copy preserves read-only attributes from the extracted ZIP.
        Remove-Item -LiteralPath $stageIo -Recurse -Force -ErrorAction Stop
    }
    if ($temporaryNode) { [IO.File]::Delete($temporaryNode) }
}
