param([Parameter(Mandatory=$true)] [ValidatePattern('^worker-[0-9]{14}-[a-z0-9]{4}$')] [string]$Run)
$ErrorActionPreference='Stop'
if ($env:USERNAME -ine 'rusuban') { throw 'Use the dedicated standard account.' }
$pipe=[IO.Pipes.NamedPipeClientStream]::new('.', 'RusubanDesktopQA', [IO.Pipes.PipeDirection]::InOut)
try {
    $pipe.Connect(5000)
    $reader=[IO.StreamReader]::new($pipe,[Text.Encoding]::UTF8,$false,4096,$true)
    $writer=[IO.StreamWriter]::new($pipe,[Text.UTF8Encoding]::new($false),4096,$true)
    $writer.AutoFlush=$true
    $writer.WriteLine($Run)
    while ($null -ne ($line=[Console]::ReadLine())) {
        $message=$line | ConvertFrom-Json
        $writer.WriteLine($line)
        if ($null -ne $message.id) {
            $response=$reader.ReadLine()
            if ($null -eq $response) { throw 'The guest desktop driver disconnected.' }
            [Console]::WriteLine($response)
        }
    }
} finally {
    $pipe.Dispose()
}