param([switch]$NoBrowser, [switch]$KeepWindow, [Guid]$HandoffSession = [Guid]::Empty)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms, System.Drawing
$installRoot = Split-Path -Parent $PSScriptRoot
$sessionId = if ($HandoffSession -eq [Guid]::Empty) { [Guid]::NewGuid() } else { $HandoffSession }
$sessionDir = Join-Path ([IO.Path]::GetTempPath()) ('shiftmgmt-start-' + $sessionId.ToString('N'))
[IO.Directory]::CreateDirectory($sessionDir) | Out-Null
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
      <StackPanel Grid.Row="1" VerticalAlignment="Center"><TextBlock Text="교대근무관리 시스템" FontSize="22" FontWeight="Bold"/><TextBlock Text="업무를 시작할 준비를 하고 있습니다" Foreground="#73839A" FontSize="12" Margin="0,4,0,0"/></StackPanel>
      <Grid Grid.Row="2" VerticalAlignment="Bottom" Margin="0,0,0,8"><TextBlock x:Name="Stage" Text="시작 준비" FontWeight="SemiBold" FontSize="14"/><TextBlock x:Name="Percent" Text="0%" HorizontalAlignment="Right" FontWeight="Bold" FontSize="18" Foreground="#3E56B6"/></Grid>
      <ProgressBar x:Name="Progress" Grid.Row="3" Minimum="0" Maximum="100" Height="9" VerticalAlignment="Center" BorderThickness="0" Background="#E9EEF6" Foreground="#3E56B6"/>
      <TextBlock x:Name="Message" Grid.Row="4" Text="실행 환경을 준비합니다." TextWrapping="Wrap" FontSize="12" Foreground="#61748C" Margin="0,10,0,0"/>
      <Grid Grid.Row="5" Margin="0,10,0,0"><Grid.RowDefinitions><RowDefinition Height="Auto"/><RowDefinition Height="*"/></Grid.RowDefinitions><TextBlock x:Name="Hint" Text="준비 단계가 완료될 때 진행률이 올라갑니다." FontSize="11" Foreground="#73839A" TextWrapping="Wrap"/><StackPanel Grid.Row="1" Orientation="Horizontal" HorizontalAlignment="Right" VerticalAlignment="Bottom"><Button x:Name="OpenLog" Content="안내 보기" Visibility="Collapsed" Padding="12,7" Margin="0,0,8,0"/><Button x:Name="Exit" Content="닫기" Padding="14,7"/></StackPanel></Grid>
    </Grid>
  </Border>
</Window>
'@
$window = [Windows.Markup.XamlReader]::Load((New-Object Xml.XmlNodeReader $xaml))
$ui = @{}
foreach ($name in 'Logo','Version','Stage','Percent','Progress','Message','Hint','OpenLog','Exit') { $ui[$name] = $window.FindName($name) }
$logoPath = Join-Path $installRoot 'dist\browser\web\assets\brand-logo-transparent.png'
if (Test-Path -LiteralPath $logoPath) { $ui.Logo.Source = New-Object Windows.Media.Imaging.BitmapImage ([Uri]$logoPath) }
$iconPath = Join-Path $installRoot 'dist\browser\web\assets\brand-app.ico'
$brandTrayIcon = $null
if (Test-Path -LiteralPath $iconPath) {
  $window.Icon = [Windows.Media.Imaging.BitmapFrame]::Create([Uri]$iconPath)
  $brandTrayIcon = New-Object Drawing.Icon $iconPath,32,32
}
$state = @{ process=$null; ready=$false; exitPending=$false; prompting=$false; progressLength=0; closing=$false; failed=$false; url=$null; hideAt=$null; infoPath=$null; updateNotice=$null; noticeUntil=$null }
$tray = New-Object Windows.Forms.NotifyIcon
if ($brandTrayIcon) { $tray.Icon = $brandTrayIcon } else { $tray.Icon = [Drawing.SystemIcons]::Application }
$tray.Text = '교대근무관리 시스템'
$menu = New-Object Windows.Forms.ContextMenuStrip
$openItem = $menu.Items.Add('프로그램 열기')
$statusItem = $menu.Items.Add('실행 상태 보기')
$exitItem = $menu.Items.Add('프로그램 종료')
$tray.ContextMenuStrip = $menu
$openProgram = { if ($state.url) { Start-Process -FilePath $state.url } else { $window.Show(); $window.Activate() | Out-Null } }
$openItem.Add_Click($openProgram)
$tray.Add_DoubleClick($openProgram)
$statusItem.Add_Click({ $window.Show(); $window.Activate() | Out-Null })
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
  if ($state.ready) {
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
    $ui.Message.Text='종료 요청을 전달하지 못했습니다. 업무 화면 오른쪽 위 로그아웃을 눌러 주세요.'
    $window.Show()
    return
  }
  $ui.Stage.Text = if ($action -eq 'backup-and-stop') { '백업 저장 중' } else { '프로그램 종료 중' }
  $ui.Message.Text = '자료 처리가 끝날 때까지 잠시만 기다려 주세요.'
  $ui.Exit.IsEnabled = $false
  $window.Show()
}
$exitItem.Add_Click($stopProgram)
$ui.Exit.Add_Click($stopProgram)
$ui.OpenLog.Add_Click({ if ($state.infoPath) { Start-Process -FilePath $state.infoPath } else { Start-Process -FilePath $sessionDir } })
$window.Add_Closing({ param($sender,$event) if ($state.process -and -not $state.process.HasExited) { $event.Cancel=$true; if ($state.ready -and -not $state.closing) { $window.Hide() } else { & $stopProgram } } })
$window.Add_Closed({ $tray.Visible=$false; $tray.Dispose(); if ($brandTrayIcon) { $brandTrayIcon.Dispose() }; [Windows.Threading.Dispatcher]::ExitAllFrames() })
$timer = New-Object Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(150)
$timer.Add_Tick({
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
          if ($entry.updateNotice) { $state.updateNotice = $entry.updateNotice }
        }
        $ui.Progress.Value = [Math]::Max($ui.Progress.Value, [double]$packet.percent)
        $ui.Progress.IsIndeterminate = [bool]$packet.indeterminate
        $ui.Percent.Text = if ($packet.indeterminate) { '진행 중' } else { ([int]$ui.Progress.Value).ToString() + '%' }
        $ui.Stage.Text = $packet.stage
        $ui.Message.Text = $packet.message
        if ($packet.version) { $ui.Version.Text = 'v' + $packet.version }
        if ($packet.url) { $state.url=$packet.url }
        if ($packet.status -eq 'error' -and ($packet.pid -eq $state.process.Id -or $state.process.HasExited)) { $state.failed=$true; $ui.Progress.Foreground=[Windows.Media.Brushes]::IndianRed; $ui.OpenLog.Visibility='Visible'; $ui.Hint.Text='안내 보기에서 실행 기록을 확인할 수 있습니다.' }
        if ($state.updateNotice -and -not $state.failed) {
          $ui.Hint.Text=$state.updateNotice
          if (!$state.infoPath) { $ui.OpenLog.Content='실행 기록 보기'; $ui.OpenLog.Visibility='Visible' }
        }
        if ($packet.status -eq 'closing') { $state.closing=$true; $tray.Visible=$false }
        if ($packet.status -eq 'backup-error' -and $state.exitPending) {
          $state.exitPending=$false; $ui.Exit.IsEnabled=$true; $ui.Hint.Text='문제를 해결한 뒤 프로그램 종료를 다시 눌러 주세요.'; $window.Show()
        }
        if ($packet.status -eq 'restarting') { $state.closing=$true; return }
        if ($packet.status -eq 'existing') {
          $state.closing=$true
          if ($state.updateNotice) { $state.noticeUntil=[DateTime]::UtcNow.AddSeconds(4) }
        }
        if ($packet.status -eq 'ready' -and -not $state.ready) {
          $state.ready=$true; $state.hideAt=[DateTime]::UtcNow.AddMilliseconds(900); $tray.Visible=$true
          $ui.Exit.Content='프로그램 종료'
          if ($state.updateNotice) { $state.hideAt=[DateTime]::UtcNow.AddSeconds(4) } else { $ui.Hint.Text='알림 영역 아이콘에서 프로그램을 열거나 종료할 수 있습니다.' }
          if ($packet.bootstrapPath) { $state.infoPath=$packet.bootstrapPath; $ui.OpenLog.Content='최초 로그인 안내'; $ui.OpenLog.Visibility='Visible'; $state.hideAt=$null }
        }
        $state.progressLength=$completeLength
      }
    }
  } catch { } # A partial final JSONL record is retried on the next timer tick.
  if ($state.process -and $state.process.HasExited) {
    if ($state.noticeUntil -and [DateTime]::UtcNow -lt $state.noticeUntil) { return }
    if ($state.closing -or ($state.exitPending -and $state.process.ExitCode -eq 0)) { $timer.Stop(); $window.Close(); return }
    if (-not $state.failed) { $state.failed=$true; $state.hideAt=$null; $tray.Visible=$false; $ui.Progress.IsIndeterminate=$false; $ui.Percent.Text=''; $ui.Stage.Text='실행이 종료되었습니다'; $ui.Message.Text='안내 보기에서 실행 기록을 확인한 뒤 다시 실행해 주세요.'; $ui.OpenLog.Visibility='Visible'; $window.Show() }
  }
  if ($state.ready -and -not $KeepWindow -and $state.hideAt -and [DateTime]::UtcNow -ge $state.hideAt) { $state.hideAt=$null; $window.Hide() }
})
$window.Add_ContentRendered({
  if ($state.process -or $state.failed) { return }
  try {
    $nodePath = Join-Path $installRoot 'runtime\node.exe'
    $launcherPath = Join-Path $PSScriptRoot 'start-installed.mjs'
    $launchArgs = @(('"{0}"' -f $launcherPath),'--progress-file',('"{0}"' -f $progressPath),'--control-file',('"{0}"' -f $controlPath))
    $launchArgs += '--native-exit-prompt'
    if ($HandoffSession -ne [Guid]::Empty) { $launchArgs += '--skip-update' }
    if ($NoBrowser) { $launchArgs += '--no-browser' }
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
