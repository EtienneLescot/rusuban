param([Parameter(Mandatory=$true)] [ValidatePattern('^worker-[0-9]{14}-[a-z0-9]{4}$')] [string]$Run)
$ErrorActionPreference='Stop'
if ($env:USERNAME -ine 'rusuban') { throw 'Use the dedicated standard account.' }
# One request per SSH session: the Windows SSH console may stop delivering stdin after the first line.
$line=[Console]::ReadLine()
if ($null -eq $line) { return }
$message=$line | ConvertFrom-Json
if ($null -eq $message.id) { throw 'Expected one request with an ID.' }
$pipe=[IO.Pipes.NamedPipeClientStream]::new('.', 'RusubanDesktopQA', [IO.Pipes.PipeDirection]::InOut)
try {
    $pipe.Connect(5000)
    $reader=[IO.StreamReader]::new($pipe,[Text.Encoding]::UTF8,$false,4096,$true)
    $writer=[IO.StreamWriter]::new($pipe,[Text.UTF8Encoding]::new($false),4096,$true)
    $writer.AutoFlush=$true
    $writer.WriteLine($Run)
    $writer.WriteLine($line)
    $response=$reader.ReadLine()
    if ($null -eq $response) { throw 'The guest desktop driver disconnected.' }
    [Console]::WriteLine($response)
} finally {
    $pipe.Dispose()
}
