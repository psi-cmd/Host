# Open Quick Actions in an existing Figma document.
param([string]$Query="Host Figma",[long]$Hwnd=0,[switch]$Find)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class HostFigmaWindow {
 [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after,int x,int y,int cx,int cy,uint flags);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$w=$null
for($i=0;$i -lt 24;$i++){
 $w=Get-Process Figma -ErrorAction SilentlyContinue | Where-Object {$_.MainWindowHandle -ne 0 -and (!$Hwnd -or $_.MainWindowHandle.ToInt64() -eq $Hwnd)} | Select-Object -First 1
 if($w){break}
 Start-Sleep -Milliseconds 250
}
if(!$w){throw "Figma window not found"}
if($w.MainWindowTitle -match '^(Recents|Home|Drafts|Community|All folders|Resources) - Figma$'){throw "Open a design document first"}
$h=$w.MainWindowHandle
if($Find){Write-Output $h.ToInt64();exit 0}
[void][HostFigmaWindow]::SetWindowPos($h,[IntPtr](-1),0,0,0,0,0x43)
[void][HostFigmaWindow]::SetWindowPos($h,[IntPtr](-2),0,0,0,0,0x43)
Start-Sleep -Milliseconds 250
if([HostFigmaWindow]::GetForegroundWindow() -ne $h){throw "Figma could not be activated"}
$ws=New-Object -ComObject WScript.Shell
$old=Get-Clipboard -Raw -ErrorAction SilentlyContinue
try{
 Set-Clipboard -Value $Query
 $ws.SendKeys("{ESC}")
 Start-Sleep -Milliseconds 150
 $ws.SendKeys("^/")
 Start-Sleep -Milliseconds 300
 $ws.SendKeys("^a")
 $ws.SendKeys("^v")
 Start-Sleep -Milliseconds 700
 Write-Output $h.ToInt64()
}finally{if($null -ne $old){Set-Clipboard -Value $old}}
