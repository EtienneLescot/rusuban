$ErrorActionPreference='Stop'
$identity=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this once as an administrator inside the QA guest.' }
$user=Get-LocalUser -Name rusuban
$administrators=@(Get-LocalGroupMember -SID 'S-1-5-32-544' | Select-Object -ExpandProperty SID)
if ($user.SID -in $administrators) { throw 'Desktop QA needs a standard guest account.' }
$profile=Get-CimInstance Win32_UserProfile | Where-Object SID -eq $user.SID.Value
if (!$profile.LocalPath) { throw 'Create the rusuban profile with setup-windows.ps1 before installing desktop QA.' }
$directory=Join-Path $profile.LocalPath 'rusuban/desktop-qa'
New-Item -ItemType Directory -Force -Path $directory | Out-Null
foreach ($name in @('desktop-session.ps1','start-mcp.ps1')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination (Join-Path $directory $name)
}
$account="$env:COMPUTERNAME\rusuban"
$principal=New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$trigger=New-ScheduledTaskTrigger -AtLogOn -User $account
$action=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -WindowStyle Hidden -File "'+(Join-Path $directory 'desktop-session.ps1')+'"')
$settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'Rusuban Desktop QA' -Principal $principal -Trigger $trigger -Action $action -Settings $settings -Force | Out-Null
Write-Output 'Sign in as rusuban in the guest once. The desktop driver starts in that graphical session.'