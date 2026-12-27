param([switch]$NoBrowser, [switch]$KeepWindow, [Guid]$HandoffSession = [Guid]::Empty, [switch]$RetryUpdate)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms, System.Drawing
$installRoot = Split-Path -Parent $PSScriptRoot
$windowScript = $PSCommandPath
$sessionId = if ($HandoffSession -eq [Guid]::Empty) { [Guid]::NewGuid() } else { $HandoffSession }
$sessionDir = Join-Path ([IO.Path]::GetTempPath()) ('shiftmgmt-start-' + $sessionId.ToString('N'))
[IO.Directory]::CreateDirectory($sessionDir) | Out-Null
$env:SHIFTMGMT_TEST_SHORTCUT = '0'
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
if ($desktop -and (Get-ChildItem -LiteralPath $desktop -Filter '교대근무관리 시스템*테스트*.lnk' -File -ErrorAction SilentlyContinue | Select-Object -First 1)) { $env:SHIFTMGMT_TEST_SHORTCUT = '1' }
$progressPath = Join-Path $sessionDir 'progress.jsonl'
$controlPath = Join-Path $sessionDir 'stop.request'
$stdoutPath = Join-Path $sessionDir 'startup.log'
$stderrPath = Join-Path $sessionDir 'error.log'
[xml]$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" Title="교대근무관리 시스템 · 시작" Width="570" Height="448" WindowStartupLocation="CenterScreen" ResizeMode="NoResize" Background="#F4F7FB" FontFamily="Malgun Gothic" Foreground="#24354B">
  <Window.Resources>
    <Style TargetType="Button">
      <Setter Property="Background" Value="#F3F6FC"/><Setter Property="Foreground" Value="#34518B"/><Setter Property="BorderBrush" Value="#D9E3F3"/><Setter Property="BorderThickness" Value="1"/><Setter Property="FontSize" Value="12"/><Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template"><Setter.Value><ControlTemplate TargetType="Button"><Border x:Name="ButtonBorder" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="7" Padding="{TemplateBinding Padding}"><ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/></Border><ControlTemplate.Triggers><Trigger Property="IsMouseOver" Value="True"><Setter TargetName="ButtonBorder" Property="Background" Value="#E5EDFC"/></Trigger><Trigger Property="IsEnabled" Value="False"><Setter TargetName="ButtonBorder" Property="Opacity" Value="0.5"/></Trigger><Trigger Property="IsKeyboardFocused" Value="True"><Setter TargetName="ButtonBorder" Property="BorderBrush" Value="#4264CC"/></Trigger></ControlTemplate.Triggers></ControlTemplate></Setter.Value></Setter>
    </Style>
  </Window.Resources>
  <Border Margin="18" Padding="26" Background="White" BorderBrush="#E0E7F0" BorderThickness="1" CornerRadius="16">
    <Grid><Grid.RowDefinitions><RowDefinition Height="60"/><RowDefinition Height="54"/><RowDefinition Height="38"/><RowDefinition Height="28"/><RowDefinition Height="54"/><RowDefinition Height="*"/></Grid.RowDefinitions>
      <Grid><Image x:Name="Logo" Width="205" Height="60" HorizontalAlignment="Left" Stretch="Uniform"/><TextBlock x:Name="Version" HorizontalAlignment="Right" VerticalAlignment="Center" Foreground="#73839A" FontSize="12"/></Grid>
      <StackPanel Grid.Row="1" VerticalAlignment="Center"><TextBlock Text="교대근무관리 시스템" FontSize="22" FontWeight="Bold"/><TextBlock x:Name="Subtitle" Text="업무를 시작할 준비를 하고 있습니다" Foreground="#73839A" FontSize="12" Margin="0,4,0,0"/></StackPanel>
      <Grid Grid.Row="2" VerticalAlignment="Bottom" Margin="0,0,0,8"><TextBlock x:Name="Stage" Text="시작 준비" FontWeight="SemiBold" FontSize="14"/><TextBlock x:Name="Percent" Text="0%" HorizontalAlignment="Right" FontWeight="Bold" FontSize="18" Foreground="#3E56B6"/></Grid>
      <ProgressBar x:Name="Progress" Grid.Row="3" Minimum="0" Maximum="100" Height="9" VerticalAlignment="Center" BorderThickness="0" Background="#E9EEF6" Foreground="#3E56B6"/>
      <TextBlock x:Name="Message" Grid.Row="4" Text="실행 환경을 준비합니다." TextWrapping="Wrap" FontSize="12" Foreground="#61748C" Margin="0,10,0,0"/>
      <Grid Grid.Row="5" Margin="0,10,0,0">
        <Grid.RowDefinitions><RowDefinition Height="*"/><RowDefinition Height="Auto"/></Grid.RowDefinitions>
        <TextBlock x:Name="Hint" Text="준비 단계가 완료될 때 진행률이 올라갑니다." FontSize="11" Foreground="#73839A" TextWrapping="Wrap"/>
        <Border x:Name="Recovery" Visibility="Collapsed" Padding="12,9" CornerRadius="8" Background="#F1F5FD" BorderBrush="#D5E0F2" BorderThickness="1">
          <ScrollViewer VerticalScrollBarVisibility="Auto" HorizontalScrollBarVisibility="Disabled">
            <StackPanel>
              <TextBlock x:Name="RecoveryTitle" FontWeight="SemiBold" FontSize="13"/>
              <TextBlock x:Name="RecoveryMessage" TextWrapping="Wrap" FontSize="12" Margin="0,4,0,0"/>
              <TextBlock x:Name="RecoveryHint" TextWrapping="Wrap" Foreground="#4E6078" FontSize="11" Margin="0,5,0,0"/>
            </StackPanel>
          </ScrollViewer>
        </Border>
        <WrapPanel Grid.Row="1" HorizontalAlignment="Right" Margin="0,8,0,0">
          <Button x:Name="OpenLog" Content="안내 보기" Visibility="Collapsed" Padding="12,7" Margin="0,0,8,0"/>
          <Button x:Name="RetryCheck" AutomationProperties.AutomationId="RetryUpdateCheck" Content="다시 확인" Visibility="Collapsed" Padding="12,7" Margin="0,0,8,0"/>
          <Button x:Name="Continue" AutomationProperties.AutomationId="ContinueInstalledVersion" Content="기존 버전 계속 사용" Visibility="Collapsed" Padding="14,7" FontWeight="SemiBold" Background="#E8F0FF" Foreground="#253F83"/>
          <Button x:Name="Exit" AutomationProperties.AutomationId="ExitProgram" Content="닫기" Padding="14,7"/>
        </WrapPanel>
      </Grid>
    </Grid>
  </Border>
</Window>
'@
$window = [Windows.Markup.XamlReader]::Load((New-Object Xml.XmlNodeReader $xaml))
$ui = @{}
foreach ($name in 'Logo','Version','Subtitle','Stage','Percent','Progress','Message','Hint','OpenLog','Exit','Recovery','RecoveryTitle','RecoveryMessage','RecoveryHint','RetryCheck','Continue') { $ui[$name] = $window.FindName($name) }
$logoPath = Join-Path $installRoot 'dist\browser\web\assets\brand-logo-transparent.png'
if (Test-Path -LiteralPath $logoPath) { $ui.Logo.Source = New-Object Windows.Media.Imaging.BitmapImage ([Uri]$logoPath) }
$iconPath = Join-Path $installRoot 'dist\browser\web\assets\brand-app.ico'
$brandTrayIcon = $null
if (Test-Path -LiteralPath $iconPath) {
  $window.Icon = [Windows.Media.Imaging.BitmapFrame]::Create([Uri]$iconPath)
  $brandTrayIcon = New-Object Drawing.Icon $iconPath,32,32
}
$state = @{ process=$null; ready=$false; existing=$false; awaitingExit=$false; exitPending=$false; prompting=$false; progressLength=0; closing=$false; failed=$false; url=$null; hideAt=$null; infoPath=$null; updateNotice=$null; noticeFile=$null; retryWindow=$null }
$tray = New-Object Windows.Forms.NotifyIcon
if ($brandTrayIcon) { $tray.Icon = $brandTrayIcon } else { $tray.Icon = [Drawing.SystemIcons]::Application }
$tray.Text = '교대근무관리 시스템'
$menu = New-Object Windows.Forms.ContextMenuStrip
$openItem = $menu.Items.Add('프로그램 열기')
$statusItem = $menu.Items.Add('실행 상태 보기')
$exitItem = $menu.Items.Add('프로그램 종료')
$tray.ContextMenuStrip = $menu
function Show-LauncherWindow {
  $state.hideAt=$null
  if ($window.WindowState -eq 'Minimized') { $window.WindowState='Normal' }
  $window.Topmost=$true
  $window.Show()
  $window.Activate() | Out-Null
  # Keep the final exit action visible while Windows manages keyboard focus.
  if (!$state.awaitingExit) { $window.Topmost=$false }
}
$openProgram = { if ($state.url) { Start-Process -FilePath $state.url } else { Show-LauncherWindow } }
$openItem.Add_Click($openProgram)
$tray.Add_DoubleClick($openProgram)
function Get-RecentUpdateNotice {
  if (!$state.noticeFile) { return $state.updateNotice }
  try {
    $file = Get-Item -LiteralPath $state.noticeFile
    if ($file.Length -gt 16384 -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
    $recent = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($recent.message -is [string] -and $recent.message) { return $recent }
  } catch {}
}
function Set-RecoveryPanel($notice) {
  $visible = $null -ne $notice
  $ui.Recovery.Visibility = if ($visible) { 'Visible' } else { 'Collapsed' }
  $ui.Hint.Visibility = if ($visible) { 'Collapsed' } else { 'Visible' }
  $ui.Exit.Visibility = if ($visible) { 'Collapsed' } else { 'Visible' }
  $ui.Continue.Visibility = if ($visible) { 'Visible' } else { 'Collapsed' }
  $ui.RetryCheck.Visibility = if ($visible -and $notice.retryable) { 'Visible' } else { 'Collapsed' }
  $window.Height = if ($visible) { [Math]::Min(530, [Math]::Max(448, [System.Windows.SystemParameters]::WorkArea.Height)) } else { 448 }
  if (!$visible) {
    if ($state.infoPath) { $ui.OpenLog.Content='최초 로그인 안내'; $ui.OpenLog.Visibility='Visible' }
    elseif (!$state.failed) { $ui.OpenLog.Visibility='Collapsed' }
    return
  }
  $state.hideAt=$null
  $ui.RecoveryTitle.Text = if ($notice.completed) { '업데이트 확인 완료' } else { '업데이트 안내' }
  $ui.RecoveryMessage.Text = $notice.message
  $ui.RecoveryHint.Text = if ($notice.retryable) {
    '새 버전이 있으면 프로그램이 다시 열립니다. 입력 중인 내용을 먼저 저장해 주세요.'
  } elseif (!$notice.completed) {
    "알림 영역에서 ‘실행 상태 보기’를 눌러 이 안내를 다시 볼 수 있습니다."
  } else { '' }
  if ($notice.logDirectory) {
    $ui.OpenLog.Content='실행 기록 보기'
    $ui.OpenLog.Visibility='Visible'
  } elseif (!$state.infoPath) {
    $ui.OpenLog.Visibility='Collapsed'
  }
}
$statusItem.Add_Click({
  if ($state.ready -and !$state.awaitingExit -and !$state.exitPending -and !$state.closing) {
    $state.updateNotice = Get-RecentUpdateNotice
    Set-RecoveryPanel $state.updateNotice
  }
  Show-LauncherWindow
})
$tray.Add_BalloonTipClicked({ $statusItem.PerformClick() })
function Select-ExitAction {
  [xml]$markup = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" Title="교대근무관리 시스템 · 종료" Width="490" SizeToContent="Height" WindowStartupLocation="CenterScreen" ResizeMode="NoResize" Topmost="True" FontFamily="Malgun Gothic" Background="White">
  <StackPanel Margin="24">
    <TextBlock Text="종료하기 전에 백업할까요?" FontSize="20" FontWeight="SemiBold" Margin="0,0,0,12"/>
    <TextBlock TextWrapping="Wrap" FontSize="14" Text="백업하면 이 PC에 저장된 업무 자료를 파일로 한 번 더 보관합니다. 백업하지 않아도 이미 저장한 자료는 남습니다."/>
    <TextBlock TextWrapping="Wrap" FontSize="14" Margin="0,8,0,20" Text="아직 입력 중인 내용이 있다면 취소를 누르고 업무 화면에서 먼저 저장하세요."/>
    <WrapPanel HorizontalAlignment="Right">
      <Button x:Name="Cancel" Content="취소" Padding="12,8" IsCancel="True"/>
      <Button x:Name="Skip" Content="저장 안하고 닫기" Padding="12,8" Margin="8,0"/>
      <Button x:Name="Save" Content="저장 후 닫기" Padding="12,8" Background="#3559B5" Foreground="White"/>
    </WrapPanel>
  </StackPanel>
</Window>
'@
  $prompt = [Windows.Markup.XamlReader]::Load((New-Object Xml.XmlNodeReader $markup))
  $prompt.Tag = 'cancel'
  $prompt.FindName('Cancel').Add_Click({ $prompt.Close() })
  $prompt.FindName('Skip').Add_Click({ $prompt.Tag = 'stop'; $prompt.Close() })
  $prompt.FindName('Save').Add_Click({ $prompt.Tag = 'backup-and-stop'; $prompt.Close() })
  $prompt.Add_ContentRendered({ $prompt.FindName('Cancel').Focus() | Out-Null })
  $prompt.ShowDialog() | Out-Null
  return $prompt.Tag
}
$stopProgram = {
  if ($state.closing -or $state.exitPending -or $state.prompting) { return }
  if (!$state.process -or $state.process.HasExited) { $window.Close(); return }
  $action = 'stop'
  if ($state.awaitingExit) {
    $action = 'stop-after-logout'
  } elseif ($state.ready) {
    $state.prompting = $true
    try { $action = Select-ExitAction } finally { $state.prompting = $false }
    if ($action -eq 'cancel') { return }
  }
  $state.exitPending = $true
  $state.hideAt = $null
  $requestTemp = $controlPath + '.tmp'
  try {
    [IO.File]::WriteAllText($requestTemp, $action)
    [IO.File]::Move($requestTemp, $controlPath)
  } catch {
    $state.exitPending=$false
    $ui.Message.Text='종료 요청을 전달하지 못했습니다. 프로그램 종료를 다시 눌러 주세요.'
    $window.Show()
    return
  }
  Set-RecoveryPanel $null
  $ui.Stage.Text = if ($action -eq 'backup-and-stop') { '백업 저장 중' } else { '프로그램 종료 중' }
  $ui.Message.Text = '자료 처리가 끝날 때까지 잠시만 기다려 주세요.'
  $ui.Exit.IsEnabled = $false
  $window.Show()
}
$exitItem.Add_Click($stopProgram)
$ui.Exit.Add_Click($stopProgram)
$continueInstalled = {
  $window.Hide()
  if ($state.existing) {
    $state.closing=$true
    if ($state.process.HasExited) { $window.Close() }
  }
}
$ui.Continue.Add_Click({
  if ($state.ready -and $state.infoPath) { Set-RecoveryPanel $null }
  else { & $continueInstalled }
})
$ui.RetryCheck.Add_Click({
  if (!$state.updateNotice.retryable -or $state.exitPending -or $state.closing -or
      ($state.retryWindow -and !$state.retryWindow.HasExited)) { return }
  $ui.RetryCheck.IsEnabled=$false
  try {
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $arguments = @('-NoLogo', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass',
      '-File', ('"' + $windowScript + '"'), '-RetryUpdate')
    if ($NoBrowser) { $arguments += '-NoBrowser' }
    if ($KeepWindow) { $arguments += '-KeepWindow' }
    $state.retryWindow = Start-Process -FilePath $powershell -ArgumentList $arguments -WorkingDirectory $installRoot -WindowStyle Hidden -PassThru
    & $continueInstalled
  } catch {
    $ui.RecoveryHint.Text='다시 확인 창을 열지 못했습니다. 잠시 뒤 다시 확인하거나 기존 버전을 계속 사용하세요.'
    $ui.RetryCheck.IsEnabled=$true
  }
})
$ui.OpenLog.Add_Click({
  if ($state.infoPath -and $ui.Recovery.Visibility -ne 'Visible') { Start-Process -FilePath $state.infoPath; return }
  $logDir=$sessionDir
  if ($state.updateNotice.logDirectory) {
    $candidate=[string]$state.updateNotice.logDirectory
    if ([IO.Path]::GetDirectoryName($candidate) -ieq [IO.Path]::GetDirectoryName($sessionDir) -and
        [IO.Path]::GetFileName($candidate) -match '^shiftmgmt-start-[a-f0-9]{32}$' -and
        (Test-Path -LiteralPath $candidate -PathType Container) -and
        !([IO.File]::GetAttributes($candidate) -band [IO.FileAttributes]::ReparsePoint)) { $logDir=$candidate }
  }
  Start-Process -FilePath $logDir
})
$window.Add_Closing({
  param($sender,$event)
  if ($state.process -and !$state.process.HasExited) {
    $event.Cancel=$true
    if ($state.ready -and !$state.closing) { $window.Topmost=$false; $window.Hide() }
    elseif ($state.existing) { $state.closing=$true; $window.Hide() }
    else { & $stopProgram }
  }
})
$window.Add_Closed({
  $timer.Stop()
  $tray.Visible=$false
  $tray.Dispose()
  if ($state.retryWindow) { $state.retryWindow.Dispose() }
  if ($brandTrayIcon) { $brandTrayIcon.Dispose() }
  [Windows.Threading.Dispatcher]::ExitAllFrames()
})
$timer = New-Object Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(150)
$timer.Add_Tick({
  # Read the final complete packet after observing the process exit. A helper may
  # finish writing its result between this tick's progress read and the next one.
  $exited = $state.process -and $state.process.HasExited
  try {
    if ((Test-Path -LiteralPath $progressPath) -and -not $state.closing -and -not $state.failed) {
      $progressStream = New-Object IO.FileStream $progressPath,([IO.FileMode]::Open),([IO.FileAccess]::Read),([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
      $progressReader = New-Object IO.StreamReader $progressStream,([Text.Encoding]::UTF8)
      try { $progressText = $progressReader.ReadToEnd() } finally { $progressReader.Dispose() }
      $completeLength = $progressText.LastIndexOf("`n") + 1
      if ($completeLength -gt $state.progressLength) {
        $progressLines = $progressText.Substring($state.progressLength, $completeLength - $state.progressLength).TrimEnd() -split "`n"
        $packets = @($progressLines | ForEach-Object { $_ | ConvertFrom-Json })
        $packet = $packets[-1]
        # A fallback can be followed by a ready packet from a different process within one tick.
        foreach ($entry in $packets) {
          if ($entry.updateNoticeFile) { $state.noticeFile = $entry.updateNoticeFile }
          if ($entry.updateNotice) {
            $state.updateNotice = @{ message=$entry.updateNotice; retryable=[bool]$entry.retryableUpdate; logDirectory=$sessionDir }
          }
        }
        $ui.Progress.Value = [Math]::Max($ui.Progress.Value, [double]$packet.percent)
        $ui.Progress.IsIndeterminate = [bool]$packet.indeterminate
        $ui.Percent.Text = if ($packet.indeterminate) { '진행 중' } else { ([int]$ui.Progress.Value).ToString() + '%' }
        $ui.Stage.Text = $packet.stage
        $ui.Message.Text = $packet.message
        if ($packet.version) {
          $ui.Version.Text = 'v' + $packet.version
          if ($packet.testInstall) { $ui.Version.Text = '시험판 ' + $ui.Version.Text; $window.Title='교대근무관리 시스템 · 시험판' }
        }
        if ($packet.url) { $state.url=$packet.url }
        if ($packet.status -eq 'error' -and ($packet.pid -eq $state.process.Id -or $state.process.HasExited)) { $state.failed=$true; $ui.Progress.Foreground=[Windows.Media.Brushes]::IndianRed; $ui.OpenLog.Visibility='Visible'; $ui.Hint.Text='안내 보기에서 실행 기록을 확인할 수 있습니다.' }
        if ($packet.status -eq 'closing') { $state.closing=$true; $tray.Visible=$false }
        if ($packet.status -eq 'backup-error' -and $state.exitPending) {
          $state.exitPending=$false; $ui.Exit.IsEnabled=$true; $ui.Hint.Text='문제를 해결한 뒤 프로그램 종료를 다시 눌러 주세요.'; $window.Show()
        }
        if ($packet.status -eq 'exit-confirmation-required') {
          $state.awaitingExit=$false; $state.exitPending=$false; $ui.Exit.IsEnabled=$true
          $ui.Hint.Text=''
          Show-LauncherWindow
          $ui.Exit.Focus() | Out-Null
        }
        if ($packet.status -eq 'restarting') { $state.closing=$true; return }
        if ($packet.status -eq 'existing') {
          $state.existing=$true
          if (!$state.updateNotice -and $RetryUpdate) {
            $state.updateNotice = @{ message=$packet.message; retryable=$false; completed=$true }
          }
          if ($state.updateNotice) {
            Set-RecoveryPanel $state.updateNotice
            $window.Activate() | Out-Null
          } else { $state.closing=$true }
        }
        if ($packet.status -eq 'ready' -and -not $state.ready) {
          $state.ready=$true; $tray.Visible=$true
          $ui.Exit.Content='프로그램 종료'
          $ui.Hint.Text='알림 영역 아이콘에서 프로그램을 열거나 종료할 수 있습니다.'
          if ($packet.bootstrapPath) { $state.infoPath=$packet.bootstrapPath; $ui.OpenLog.Content='최초 로그인 안내'; $ui.OpenLog.Visibility='Visible' }
          if ($state.updateNotice) {
            Set-RecoveryPanel $state.updateNotice
            if (!$packet.browserOpened) { $window.Activate() | Out-Null }
          }
          if ($packet.browserOpened -and !$KeepWindow) {
            $state.hideAt=[DateTime]::UtcNow.AddMilliseconds(900)
            if ($state.updateNotice) {
              $tray.ShowBalloonTip(7000, '업데이트 안내', '알림 영역의 실행 상태 보기에서 업데이트 안내를 확인할 수 있습니다.', [Windows.Forms.ToolTipIcon]::Info)
            } elseif ($packet.firstAdminLogin) {
              $tray.ShowBalloonTip(7000, '최초 로그인 안내', '알림 영역의 실행 상태 보기에서 최초 로그인 안내를 열 수 있습니다.', [Windows.Forms.ToolTipIcon]::Info)
            }
          }
        }
        if ($packet.status -eq 'awaiting-exit') {
          $state.ready=$true; $state.awaitingExit=$true; $state.exitPending=$false; $tray.Visible=$true
          $window.Title='교대근무관리 시스템 · 종료'
          $ui.Subtitle.Text='업무 화면에서 로그아웃했습니다.'
          Set-RecoveryPanel $null
          $ui.OpenLog.Visibility='Collapsed'
          $ui.Hint.Text=''
          $ui.Exit.Content='프로그램 종료'
          $ui.Exit.IsEnabled=$true
          Show-LauncherWindow
          $ui.Exit.Focus() | Out-Null
        }
        $state.progressLength=$completeLength
      }
    }
  } catch { } # A partial final JSONL record is retried on the next timer tick.
  if ($exited) {
    # A connected helper has finished. The existing program is still running
    # and the recovery actions belong to this window until the user dismisses it.
    if ($state.existing -and !$state.closing -and !$state.failed) { return }
    if ($state.closing -or ($state.exitPending -and $state.process.ExitCode -eq 0)) { $timer.Stop(); $window.Close(); return }
    if (-not $state.failed) { $state.failed=$true; $state.hideAt=$null; $tray.Visible=$false; Set-RecoveryPanel $null; $ui.Progress.IsIndeterminate=$false; $ui.Percent.Text=''; $ui.Stage.Text='실행이 종료되었습니다'; $ui.Message.Text='안내 보기에서 실행 기록을 확인한 뒤 다시 실행해 주세요.'; $ui.OpenLog.Visibility='Visible'; $window.Show() }
  }
  if ($state.retryWindow -and $state.retryWindow.HasExited) {
    $state.retryWindow.Dispose(); $state.retryWindow=$null; $ui.RetryCheck.IsEnabled=$true
  }
  if ($state.ready -and -not $KeepWindow -and $state.hideAt -and [DateTime]::UtcNow -ge $state.hideAt) { $state.hideAt=$null; $window.Hide() }
})
$window.Add_ContentRendered({
  if ($state.process -or $state.failed) { return }
  try {
    $nodePath = Join-Path $installRoot 'runtime\node.exe'
    $launcherPath = Join-Path $PSScriptRoot 'start-installed.mjs'
    $launchArgs = @(('"{0}"' -f $launcherPath),'--progress-file',('"{0}"' -f $progressPath),'--control-file',('"{0}"' -f $controlPath))
    $launchArgs += @('--native-exit-prompt', '--native-logout-handoff')
    if ($HandoffSession -ne [Guid]::Empty) { $launchArgs += '--skip-update' }
    if ($NoBrowser) { $launchArgs += '--no-browser' }
    if ($RetryUpdate) { $launchArgs += '--retry-update' }
    # Node creates its file I/O pool at startup. Keep it within the verifier's 16-file batch.
    if (!$env:UV_THREADPOOL_SIZE) {
      $env:UV_THREADPOOL_SIZE = [string][Math]::Min(16, [Math]::Max(4, 2 * [Environment]::ProcessorCount))
    }
    $state.process = Start-Process -FilePath $nodePath -ArgumentList $launchArgs -WorkingDirectory $installRoot -WindowStyle Hidden -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -PassThru
  } catch { $state.failed=$true; $ui.Stage.Text='실행할 수 없습니다'; $ui.Message.Text='설치 파일 또는 실행 권한을 확인해 주세요. ' + $_.Exception.Message; $ui.OpenLog.Visibility='Visible' }
})
$window.Show()
$timer.Start()
[Windows.Threading.Dispatcher]::Run()
