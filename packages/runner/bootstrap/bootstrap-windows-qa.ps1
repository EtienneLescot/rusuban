# Zero-friction idempotent Administrator bootstrap for Windows QA runners.
# Usage (Administrator PowerShell):
#   .\bootstrap-windows-qa.ps1 -Token "<runner-token>" -CloudUrl "wss://your-cloud.example.com/ws/runner"
param(
	[Parameter(Mandatory = $true)][string]$Token,
	[Parameter(Mandatory = $true)][string]$CloudUrl,
	[string]$RunnerName = $env:COMPUTERNAME.ToLowerInvariant(),
	[ValidateSet("dedicated-qa", "ephemeral-vm", "personal")][string]$TrustMode = "dedicated-qa",
	[string]$QaUser = "rusuban",
	[string]$AutologonExe = ""
)

$ErrorActionPreference = "Stop"

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
	throw "Run this script in an elevated Administrator PowerShell session."
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$runnerRoot = Split-Path -Parent $scriptDir
$installDir = "C:\Program Files\Rusuban\Runner"
$configDir = "C:\ProgramData\Rusuban"

# 1. Create dedicated QA account & generate password for AutoLogon
$user = Get-LocalUser -Name $QaUser -ErrorAction SilentlyContinue
$plainPass = $null
if (-not $user) {
	$bytes = New-Object byte[] 24
	[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
	$plainPass = "Rb!" + [Convert]::ToBase64String($bytes)
	$secure = ConvertTo-SecureString $plainPass -AsPlainText -Force
	$user = New-LocalUser -Name $QaUser -Password $secure -FullName "Rusuban QA Runner" -PasswordNeverExpires
	Add-LocalGroupMember -SID "S-1-5-32-545" -Member $QaUser
	$cred = New-Object Management.Automation.PSCredential($QaUser, $secure)
	Start-Process -FilePath "cmd.exe" -ArgumentList "/c exit" -Credential $cred -LoadUserProfile -WindowStyle Hidden -Wait
}

# 2. Configure Sysinternals AutoLogon (or Winlogon fallback when Autologon64.exe is not present)
if ($plainPass) {
	if ($AutologonExe -and (Test-Path -LiteralPath $AutologonExe)) {
		& $AutologonExe /accepteula $QaUser $env:COMPUTERNAME $plainPass
	} else {
		$winlogon = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon"
		Set-ItemProperty -Path $winlogon -Name "AutoAdminLogon" -Value "1"
		Set-ItemProperty -Path $winlogon -Name "DefaultUserName" -Value $QaUser
		Set-ItemProperty -Path $winlogon -Name "DefaultDomainName" -Value $env:COMPUTERNAME
		Set-ItemProperty -Path $winlogon -Name "DefaultPassword" -Value $plainPass
	}
}

# 3. Disable sleep, hibernation, lockscreen, SmartScreen, and interactive UAC prompts for QA
powercfg /change standby-timeout-ac 0
powercfg /change monitor-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
Set-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System" -Name "ConsentPromptBehaviorAdmin" -Value 0 -Type DWord
Set-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer" -Name "SmartScreenEnabled" -Value "Off" -Type String

# 4. Deploy runner files & config
New-Item -ItemType Directory -Force -Path $installDir, $configDir | Out-Null
if (Test-Path (Join-Path $runnerRoot "dist")) {
	Copy-Item -Recurse -Force (Join-Path $runnerRoot "dist") $installDir
}
Copy-Item -Force (Join-Path $runnerRoot "package.json") (Join-Path $installDir "package.json")
$targetModules = Join-Path $installDir "node_modules"
if (Test-Path -LiteralPath $targetModules) {
	cmd /c rmdir "$targetModules" 2>$null | Out-Null
}
$repoRoot = Split-Path -Parent (Split-Path -Parent $runnerRoot)
$workspaceModules = Join-Path $repoRoot "node_modules"
$localModules = Join-Path $runnerRoot "node_modules"
if (Test-Path (Join-Path $workspaceModules "@rusuban")) {
	New-Item -ItemType Junction -Path $targetModules -Target $workspaceModules | Out-Null
} elseif (Test-Path $localModules) {
	New-Item -ItemType Junction -Path $targetModules -Target $localModules | Out-Null
} elseif (Test-Path $workspaceModules) {
	New-Item -ItemType Junction -Path $targetModules -Target $workspaceModules | Out-Null
}

$nodeBin = (Get-Command node -ErrorAction Stop).Source
$supervisorCmd = "`"$nodeBin`" `"$installDir\dist\cli-supervisor.js`" --cloud-url `"$CloudUrl`" --name `"$RunnerName`" --token `"$Token`" --trust `"$TrustMode`""

# 5. Register SYSTEM supervisor service via NSSM (if installed) or NT AUTHORITY\SYSTEM AtStartup Scheduled Task
# (Avoids Win32 Error 1053 from passing a non-SCM wrapper like cmd.exe to New-Service.)
$serviceName = "RusubanSupervisor"
$wrapperBat = Join-Path $configDir "supervisor-service.cmd"
Set-Content -LiteralPath $wrapperBat -Value "@echo off`r`nset RUSUBAN_OS_CONTROL=root-daemon`r`n$supervisorCmd`r`n" -Encoding ascii
icacls $wrapperBat /inheritance:r /grant:r "*S-1-5-18:(F)" "*S-1-5-32-544:(F)" | Out-Null
$nssm = Get-Command nssm -ErrorAction SilentlyContinue
if ($nssm) {
	if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
		& $nssm.Source stop $serviceName | Out-Null
		& $nssm.Source remove $serviceName confirm | Out-Null
	}
	& $nssm.Source install $serviceName $nodeBin "`"$installDir\dist\cli-supervisor.js`" --cloud-url `"$CloudUrl`" --name `"$RunnerName`" --token `"$Token`" --trust `"$TrustMode`"" | Out-Null
	& $nssm.Source set $serviceName AppEnvironmentExtra "RUSUBAN_OS_CONTROL=root-daemon" | Out-Null
	& $nssm.Source start $serviceName | Out-Null
} else {
	$sysPrincipal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
	$sysTrigger = New-ScheduledTaskTrigger -AtStartup
	$sysAction = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$wrapperBat`""
	$sysSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1)
	Register-ScheduledTask -TaskName $serviceName -Principal $sysPrincipal -Trigger $sysTrigger -Action $sysAction -Settings $sysSettings -Force | Out-Null
	Start-ScheduledTask -TaskName $serviceName
}

# 6. Register Interactive AtLogOn task for GUI agent inside the desktop session
$account = "$env:COMPUTERNAME\$QaUser"
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
$action = New-ScheduledTaskAction -Execute $nodeBin -Argument "`"$installDir\dist\cli-gui-agent.js`""
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName "RusubanRunnerGUIAgent" -Principal $taskPrincipal -Trigger $trigger -Action $action -Settings $settings -Force | Out-Null

Write-Output "Windows QA Runner bootstrap complete ($RunnerName)."
