$ErrorActionPreference='Stop'
if ($env:USERNAME -ine 'rusuban') { throw 'Start the driver in the dedicated standard account.' }
Add-Type -AssemblyName System.Drawing,System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class QaDesktop {
    [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value, uint length, out uint needed);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, int scroll, UIntPtr extra);
    public static bool Interactive() {
        var desktop = OpenInputDesktop(0, false, 1);
        if (desktop == IntPtr.Zero) return false;
        try {
            var name = new StringBuilder(128);
            uint needed;
            return GetUserObjectInformation(desktop, 2, name, 256, out needed) && name.ToString() == "Default";
        } finally { CloseDesktop(desktop); }
    }
}
"@
$session=(Get-Process -Id $PID).SessionId
if ($session -eq 0) { throw 'Run the driver from the guest console session.' }
$leasePath=Join-Path $HOME 'rusuban/.lease/lease.json'
function Assert-Lease([string]$run) {
    if ($run -notmatch '^worker-[0-9]{14}-[a-z0-9]{4}$' -or
        $session -ne [QaDesktop]::WTSGetActiveConsoleSessionId() -or ![QaDesktop]::Interactive()) {
        throw 'The dedicated Windows console is locked or unavailable.'
    }
    $lease=Get-Content -Raw -LiteralPath $leasePath | ConvertFrom-Json
    if ($lease.run -cne $run -or [DateTimeOffset]::Parse($lease.expires) -le [DateTimeOffset]::UtcNow) {
        throw 'This worker no longer holds the guest desktop QA lease.'
    }
}
function Read-DesktopLine([IO.StreamReader]$reader,[string]$run) {
    $read=$reader.ReadLineAsync()
    if (!$run) {
        if (!$read.Wait(15000)) { throw 'The guest desktop QA connection did not provide a worker ID.' }
    } else {
        # A dead SSH client must not keep the only pipe instance after its run ends.
        while (!$read.Wait(2000)) { Assert-Lease $run }
    }
    return $read.GetAwaiter().GetResult()
}
function Move-Pointer([int]$x,[int]$y) {
    $point=[Drawing.Point]::new($x,$y)
    if (![Windows.Forms.Screen]::PrimaryScreen.Bounds.Contains($point)) { throw 'Point is outside the guest display.' }
    [Windows.Forms.Cursor]::Position=$point
}
function Send-Mouse([uint32]$flags,[int]$delta=0) {
    [QaDesktop]::mouse_event($flags,0,0,$delta,[UIntPtr]::Zero)
}
function Text-Reply([string]$value) { @{type='text';text=$value} }
function Invoke-DesktopTool([string]$tool,$arg) {
    switch ($tool) {
        'doctor' {
            $size=[Windows.Forms.Screen]::PrimaryScreen.Bounds
            return Text-Reply "Windows guest console ${session}, $($size.Width) x $($size.Height). Real desktop capture and input are available while unlocked."
        }
        'screenshot' {
            if ($null -ne $arg.window_id) { throw 'Use a full guest screenshot.' }
            $bounds=[Windows.Forms.Screen]::PrimaryScreen.Bounds
            $limit=1280
            if ($null -ne $arg.max_width) { $limit=[Math]::Max(320,[Math]::Min(2048,[int]$arg.max_width)) }
            $width=[Math]::Min($bounds.Width,$limit)
            $height=[int]($bounds.Height*$width/$bounds.Width)
            $screen=[Drawing.Bitmap]::new($bounds.Width,$bounds.Height)
            $graphics=[Drawing.Graphics]::FromImage($screen)
            $scaled=$null
            $memory=[IO.MemoryStream]::new()
            try {
                $graphics.CopyFromScreen($bounds.Location,[Drawing.Point]::Empty,$bounds.Size)
                $scaled=[Drawing.Bitmap]::new($screen,$width,$height)
                $scaled.Save($memory,[Drawing.Imaging.ImageFormat]::Png)
                Text-Reply "Image ${width}x${height}. Use original guest coordinates $($bounds.Width)x$($bounds.Height)."
                @{type='image';mimeType='image/png';data=[Convert]::ToBase64String($memory.ToArray())}
            } finally {
                if ($scaled) { $scaled.Dispose() }
                $memory.Dispose()
                $graphics.Dispose()
                $screen.Dispose()
            }
        }
        'list_windows' {
            $windows=Get-Process | Where-Object { $_.SessionId -eq $session -and $_.MainWindowHandle -ne 0 }
            return Text-Reply (($windows | ForEach-Object {"$($_.MainWindowHandle.ToInt64()) $($_.ProcessName) $($_.MainWindowTitle)"}) -join "`n")
        }
        'activate_window' {
            $handle=[IntPtr]::new([int64]$arg.window_id)
            if (!(Get-Process | Where-Object { $_.SessionId -eq $session -and $_.MainWindowHandle -eq $handle })) { throw 'Unknown window in this guest session.' }
            if (![QaDesktop]::SetForegroundWindow($handle)) { throw 'Use a guest screenshot and click to focus this window.' }
        }
        'click' {
            Move-Pointer $arg.x $arg.y
            Start-Sleep -Milliseconds 100
            $flags=switch ($arg.button) {
                'right' { @(8,16) }
                'middle' { @(32,64) }
                default { @(2,4) }
            }
            $count=[Math]::Max(1,[Math]::Min(3,[int]$arg.click_count))
            for ($n=0;$n -lt $count;$n++) { Send-Mouse $flags[0]; Send-Mouse $flags[1] }
        }
        'drag' {
            Move-Pointer $arg.start_x $arg.start_y
            Start-Sleep -Milliseconds 100
            Send-Mouse 2
            try {
                for ($i=1;$i -le 12;$i++) {
                    $progress=$i/12
                    Move-Pointer ($arg.start_x+($arg.end_x-$arg.start_x)*$progress) ($arg.start_y+($arg.end_y-$arg.start_y)*$progress)
                    Start-Sleep -Milliseconds 10
                }
            } finally { Send-Mouse 4 }
        }
        'scroll' {
            if ($null -ne $arg.x -and $null -ne $arg.y) { Move-Pointer $arg.x $arg.y }
            $ticks=120*[Math]::Max(1,[Math]::Min(12,[int]$arg.pages))
            switch ($arg.direction) {
                'up' { Send-Mouse 2048 $ticks }
                'down' { Send-Mouse 2048 (-$ticks) }
                'left' { Send-Mouse 4096 (-$ticks) }
                'right' { Send-Mouse 4096 $ticks }
                default { throw 'Unknown scroll direction.' }
            }
        }
        'press_key' {
            $parts=$arg.key.ToLowerInvariant().Split('+')
            $prefix=''
            for ($i=0;$i -lt $parts.Length-1;$i++) {
                $prefix+=switch ($parts[$i]) {
                    {$_ -in @('ctrl','control')} {'^'}
                    'shift' {'+'}
                    'alt' {'%'}
                    default {throw 'Unsupported modifier.'}
                }
            }
            $last=$parts[-1]
            $key=switch -Regex ($last) {
                '^esc(ape)?$' {'{ESC}'}
                '^(enter|return)$' {'{ENTER}'}
                '^space$' {' '}
                '^(up|down|left|right|tab|home|end|delete|backspace|pgup|pgdn|f[1-9]|f1[0-2])$' {'{'+$last.ToUpperInvariant()+'}'}
                '^[a-z0-9]$' {$last}
                default {throw 'Unsupported key.'}
            }
            [Windows.Forms.SendKeys]::SendWait($prefix+$key)
        }
        'type_text' {
            if ($arg.text.Length -gt 1024) { throw 'Type at most 1024 characters at once.' }
            [Windows.Forms.SendKeys]::SendWait(($arg.text -replace '([+^%~(){}])','{$1}'))
        }
        default { throw 'Unsupported desktop action.' }
    }
    return Text-Reply 'OK'
}
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$security=[IO.Pipes.PipeSecurity]::new()
$security.SetAccessRuleProtection($true,$false)
$security.AddAccessRule([IO.Pipes.PipeAccessRule]::new($sid,[IO.Pipes.PipeAccessRights]::FullControl,[Security.AccessControl.AccessControlType]::Allow))
while ($true) {
    $pipe=[IO.Pipes.NamedPipeServerStream]::new('RusubanDesktopQA',[IO.Pipes.PipeDirection]::InOut,1,[IO.Pipes.PipeTransmissionMode]::Byte,[IO.Pipes.PipeOptions]::Asynchronous,4096,4096,$security)
    try {
        $pipe.WaitForConnection()
        $reader=[IO.StreamReader]::new($pipe,[Text.Encoding]::UTF8,$false,4096,$true)
        $writer=[IO.StreamWriter]::new($pipe,[Text.UTF8Encoding]::new($false),4096,$true)
        $writer.AutoFlush=$true
        $run=Read-DesktopLine $reader
        if ($null -eq $run) { continue }
        while ($null -ne ($line=Read-DesktopLine $reader $run)) {
            $message=$line | ConvertFrom-Json
            if ($null -eq $message.id) { continue }
            try {
                Assert-Lease $run
                $result=switch ($message.method) {
                    'initialize' { @{protocolVersion='2024-11-05';capabilities=@{tools=@{}};serverInfo=@{name='rusuban-windows-desktop';version='0.1.0'}} }
                    'ping' { @{} }
                    'tools/call' {
                        $content=@(Invoke-DesktopTool $message.params.name $message.params.arguments)
                        Assert-Lease $run
                        @{content=$content}
                    }
                    default { throw 'Unsupported RPC method.' }
                }
            } catch {
                $result=@{isError=$true;content=@(Text-Reply $_.Exception.Message)}
            }
            $writer.WriteLine((@{jsonrpc='2.0';id=$message.id;result=$result} | ConvertTo-Json -Compress -Depth 10))
        }
    } catch {
        Write-Warning $_.Exception.Message
        Start-Sleep -Milliseconds 250
    } finally { $pipe.Dispose() }
}
