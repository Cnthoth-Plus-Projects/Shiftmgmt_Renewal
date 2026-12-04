Option Explicit
Dim shell, files, root, installRoot, script, command
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
root = files.GetParentFolderName(WScript.ScriptFullName)
installRoot = root
If WScript.Arguments.Count = 1 Then installRoot = WScript.Arguments(0)
script = files.BuildPath(root, "scripts\desktop-launcher.ps1")
command = """" & shell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"" -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & script & """ -InstallRoot """ & installRoot & """"
shell.Run command, 0, False
