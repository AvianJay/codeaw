# Drive only a disposable tray. Leave its first bridge poll unanswered while
# repeatedly opening and dismissing its actual Win32 popup.
param([string]$Bin = 'dist/bin')
$ErrorActionPreference = 'Stop'
$binPath = (Resolve-Path -LiteralPath $Bin).Path
$name = 'codeaw-test-' + [guid]::NewGuid().ToString('N')
$dir = Join-Path ([IO.Path]::GetTempPath()) $name
[IO.Directory]::CreateDirectory($dir) | Out-Null
$ready = Join-Path $dir 'ready'
$result = Join-Path $dir 'received'
$client = Join-Path $dir 'mock.exe'
$fixture = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
public class Mock {
  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
  public static int Main(string[] args) {
    if (args.Length != 1 || args[0] != "--bridge-stdin" || GetConsoleWindow() != IntPtr.Zero) return 1;
    if (Console.In.ReadToEnd() != "synthetic-local-url") return 2;
    File.WriteAllText("received", "ok");
    return 0;
  }
}
'@
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TrayProbe {
  [StructLayout(LayoutKind.Sequential)] struct Gui {
    public int size,flags;
    public IntPtr active,focus,capture,menu,move,caret;
    public int l,t,r,b;
  }
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls,string title);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr w,int msg,int wp,int lp);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w,IntPtr pid);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint tid,ref Gui gui);
  public static bool MenuOpen(IntPtr w) {
    var data = new Gui {size=Marshal.SizeOf(typeof(Gui))};
    return GetGUIThreadInfo(GetWindowThreadProcessId(w,IntPtr.Zero),ref data) && data.menu==w && (data.flags & 4)!=0;
  }
}
'@
function Wait-Until($Check, $Label) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while (-not (& $Check)) {
        if ($watch.ElapsedMilliseconds -gt 3000) { throw "Timed out: $Label" }
        Start-Sleep -Milliseconds 15
    }
}
function New-Pipe {
    [IO.Pipes.NamedPipeServerStream]::new($name, 'InOut', 4, 'Byte', 'Asynchronous')
}
$blocked = New-Pipe
try {
    Add-Type -TypeDefinition $fixture -OutputAssembly $client -OutputType ConsoleApplication
    $poll = $blocked.WaitForConnectionAsync()
    $exe = Join-Path $binPath 'codeaw-tray.exe'
    $icon = Join-Path $binPath 'codeaw-bridge.exe'
    $arguments = @($name, $ready, $icon, (Join-Path $dir 'unused.ps1'), $client) | ForEach-Object { '"' + $_ + '"' }
    $tray = Start-Process -FilePath $exe -ArgumentList $arguments -PassThru -WindowStyle Hidden
    Wait-Until { [IO.File]::Exists($ready) -and $poll.IsCompleted } 'initial poll'
    $window = [TrayProbe]::FindWindow('CodeawTray', $name)
    if ($window -eq [IntPtr]::Zero) { throw 'Test tray did not create a shell callback window' }
    1..3 | ForEach-Object {
        $watch = [Diagnostics.Stopwatch]::StartNew()
        [TrayProbe]::PostMessage($window, 0x8001, 1, 0x205) | Out-Null
        Wait-Until { [TrayProbe]::MenuOpen($window) } 'one right click opens the popup'
        $elapsed = $watch.ElapsedMilliseconds
        Start-Sleep -Milliseconds 120
        if (-not [TrayProbe]::MenuOpen($window)) { throw 'Popup immediately disappeared' }
        [TrayProbe]::PostMessage($window, 0x1f, 0, 0) | Out-Null
        Wait-Until { -not [TrayProbe]::MenuOpen($window) } 'dismiss popup'
        Write-Host "Popup $_ opened in $elapsed ms during a stalled bridge poll"
    }
    $app = New-Pipe
    $connected = $app.WaitForConnectionAsync()
    [TrayProbe]::PostMessage($window, 0x8001, 1, 0x203) | Out-Null
    Wait-Until { $connected.IsCompleted } 'launch request'
    $reader = [IO.StreamReader]::new($app)
    $request = $reader.ReadLineAsync()
    Wait-Until { $request.IsCompleted } 'launch request payload'
    if (($request.Result | ConvertFrom-Json).command -ne 'desktopApp') { throw 'Unexpected command' }
    $bytes = [Text.Encoding]::UTF8.GetBytes('{"ok":true,"result":{"url":"synthetic-local-url"}}' + "`n")
    $app.Write($bytes,0,$bytes.Length)
    $app.Flush()
    Wait-Until { [IO.File]::Exists($result) } 'windowless launch with private pairing input'
    Write-Host "Native launch passed; tray working set: $([math]::Round($tray.WorkingSet64 / 1MB,1)) MiB"
} finally {
    if ($window) {
        [TrayProbe]::PostMessage($window, 0x1f, 0, 0) | Out-Null
        [TrayProbe]::PostMessage($window, 0x10, 0, 0) | Out-Null
    }
    $blocked.Dispose()
    if ($app) { $app.Dispose() }
    if ($tray -and -not $tray.WaitForExit(3000)) { $tray.Kill() }
    foreach ($file in @($ready,$client,$result)) { [IO.File]::Delete($file) }
    [IO.Directory]::Delete($dir)
}
