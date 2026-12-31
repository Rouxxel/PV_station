
param(
    [Parameter(Mandatory)][int] $AppProcessId,
    [Parameter(Mandatory)][string] $OutputFile
)

$ErrorActionPreference = 'Stop'
$root = Get-Process -Id $AppProcessId
if ($root.ProcessName -ne 'pv-station') { throw 'The root must be the packaged pv-station process.' }
if (Test-Path -LiteralPath $OutputFile) { throw 'Choose a new memory log file.' }
$writer = [IO.StreamWriter]::new($OutputFile, $false, [Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
try {
    while (-not $root.HasExited) {
        $before = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $rows = @(Get-CimInstance Win32_PerfRawData_PerfProc_Process)
        $after = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $processes = [Collections.Generic.HashSet[int]]::new()
        $null = $processes.Add($AppProcessId)
        do {
            $count = $processes.Count
            foreach ($row in $rows) {
                if ($row.IDProcess -gt 0 -and $processes.Contains($row.CreatingProcessID)) {
                    $null = $processes.Add($row.IDProcess)
                }
            }
        } while ($count -ne $processes.Count)
        $tree = @($rows | Where-Object { $processes.Contains($_.IDProcess) })
        if ($tree.Count -gt 1 -and ($tree.Name -match '^msedgewebview2')) {
            $writer.WriteLine((@{
                at = ($before + $after) / 2
                queryMs = $after - $before
                bytes = ($tree | Measure-Object WorkingSetPrivate -Sum).Sum
                processes = $tree.Count
            } | ConvertTo-Json -Compress))
        }
        Start-Sleep -Milliseconds 100
    }
} finally {
    $writer.Dispose()
}
