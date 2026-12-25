param(
    [string]$DesktopDir = "",
    [string]$ShortcutName = "Am-Kh Codex Switcher.lnk",
    [switch]$NoLaunch
)
$ErrorActionPreference = 'Stop'
$appDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$appPy = Join-Path $appDir 'app.py'
if (!(Test-Path -LiteralPath $appPy -PathType Leaf)) {
    throw 'app.py was not found next to install.ps1'
}
function Find-Pythonw {
    $cmd = Get-Command pythonw.exe -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) { return $cmd.Source }
    $cands = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python314\pythonw.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python313\pythonw.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\pythonw.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python311\pythonw.exe'),
        'C:\Program Files\Python314\pythonw.exe',
        'C:\Program Files\Python313\pythonw.exe',
        'C:\Program Files\Python312\pythonw.exe',
        'C:\Program Files\Python311\pythonw.exe'
    )
    foreach ($c in $cands) {
        if (Test-Path -LiteralPath $c -PathType Leaf) { return $c }
    }
    return $null
}
$pythonw = Find-Pythonw
if (!$pythonw) {
    throw 'Python 3.11+ was not found (pythonw.exe). Install Python from https://www.python.org/downloads/ then run Install.bat again.'
}
$desktop = if ($DesktopDir) { $DesktopDir } else { [Environment]::GetFolderPath('Desktop') }
New-Item -ItemType Directory -Force -Path $desktop | Out-Null
$lnkPath = Join-Path $desktop $ShortcutName
$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut($lnkPath)
$lnk.TargetPath = $pythonw
$lnk.Arguments = '-B -X utf8 "' + $appPy + '"'
$lnk.WorkingDirectory = $appDir
$ico = Join-Path $appDir 'app.ico'
if (Test-Path -LiteralPath $ico -PathType Leaf) { $lnk.IconLocation = ($ico + ',0') }
$lnk.Description = 'Am-Kh Codex Switcher - Providers, Abdo Proxy / Exo Switch, Codex Desktop & Terminal'
$lnk.Save()
Write-Host ('Shortcut created: ' + $lnkPath)

# Start the image guard now and register it to start with Windows.
$guardScript = Join-Path $appDir 'image_guard.py'
if (Test-Path -LiteralPath $guardScript -PathType Leaf) {
    try {
        Start-Process -FilePath $pythonw -ArgumentList @('-B','-X','utf8',('"' + $guardScript + '"')) -WorkingDirectory $appDir -WindowStyle Hidden
        $startup = [Environment]::GetFolderPath('Startup')
        if ($startup) {
            $guardLnk = $sh.CreateShortcut((Join-Path $startup 'Am-Kh Image Guard.lnk'))
            $guardLnk.TargetPath = $pythonw
            $guardLnk.Arguments = '-B -X utf8 "' + $guardScript + '"'
            $guardLnk.WorkingDirectory = $appDir
            if (Test-Path -LiteralPath $ico -PathType Leaf) { $guardLnk.IconLocation = ($ico + ',0') }
            $guardLnk.Description = 'Am-Kh Image Guard - shrinks oversized images before proxy requests'
            $guardLnk.Save()
            Write-Host ('Startup guard created: ' + (Join-Path $startup 'Am-Kh Image Guard.lnk'))
        }
    } catch {
        Write-Host ('Warning: could not start image guard: ' + $_.Exception.Message)
    }
}

if (!$NoLaunch) {
    Start-Process -FilePath $lnkPath
}
