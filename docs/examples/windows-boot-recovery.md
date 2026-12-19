# Recovering an unbootable Windows workstation

On October 5, 2026, an agent recovered a Windows workstation that crashed repeatedly during startup and whose recovery environment showed only a black screen with a cursor. The work spans two flows. Flow A ran on a second Windows machine's Host and reached the workstation through Host Link and SSH while it was booted into SystemRescue, WinRE and a separate WinPE; it contains 208 applies. Flow B ran on the workstation's own Host between two crash episodes and contains 108 applies. Together they roll the system volume back to a Volume Shadow Copy snapshot, repair the Windows image, restore backed-up user data and identify the cause of the recurring `CRITICAL_PROCESS_DIED` crashes.

The trace predates HostLink/2, which replaced the Host Link wire protocol in December 2026. Where the trace mentions Host Link timeouts, they refer to the HostLink/1 implementation of the time.

## Execution trace

Each numbered block pairs one historical `host_apply` payload with its selected output. Apply numbers count within their own flow. All calls in a flow reuse the flow ID obtained from `README_FIRST()`. The surrounding prose explains decisions and omitted applies. Source and output are abridged, and private identifiers and paths are replaced by placeholders. This is an edited trace, not a replayable script.

### Rolling back the system volume from a rescue system (flow A)

The workstation is booted from a USB stick into SystemRescue, which connects to Flow A's Host as the Host Link profile `sysrescue`.

**Apply 2** — Inventory the rescue environment, disks and available tools.

```js
! sysrescue run r
echo "== id/os =="; uname -a; cat /etc/os-release | head -5; whoami; uptime
echo "== fw =="; [ -d /sys/firmware/efi ] && echo UEFI || echo BIOS
echo "== lsblk =="; timeout 20 lsblk -o NAME,SIZE,TYPE,FSTYPE,LABEL,MODEL,MOUNTPOINTS
echo "== tools =="; for t in vshadowinfo vshadowmount ntfsclone ntfs-3g ntfsfix ddrescue smartctl; do
  printf '%s: ' $t; command -v $t || echo MISSING; done
! <EOF>
return r.stdout + "\n--stderr--\n" + r.stderr;

/* Output (selected output)
PRETTY_NAME="SystemRescue 13.02"
root
== fw ==
UEFI
== lsblk ==
nvme0n1p3  1.9T part ntfs   ...
sda1       1.8T part exfat  Ventoy
...
*/
```

> **Applies 3–12 omitted:** Collect partition types, SMART data and kernel messages. Several slow disk queries run past the apply deadline, so the agent moves them into a detached script and reads its log back.

The rescue system also runs an SSH server with the user's key installed. The user suggests using it, which gives the flow a direct transport for the many long Linux commands ahead.

**Apply 15** — Register a flow-local SSH profile to the same rescue system.

```js
const opts = { sshArgs: ["-o", "StrictHostKeyChecking=accept-new", "-o", "BatchMode=yes",
                         "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15"] };
const adapter = host.profiles.helpers.ssh.bash({ target: "root@<rescue-host>", ...opts });
host.profiles.register("rescue-ssh", adapter);
const r = await host.run({ on: "rescue-ssh", timeoutMs: 20000 }, "uptime; hostname; id");
return { desc: adapter.description, r: { status: r.status, out: r.stdout, error: r.error } };

/* Output (selected output)
{ "desc": "SSH Bash via root@<rescue-host>",
  "r": { "status": 0, "out": " 13:10:50 up 31 min ...\nsysrescue\nuid=0(root) ...", "error": null } }
*/
```

Every later rescue-system command in this phase uses `rescue-ssh`.

> **Applies 16–30 omitted:** Mount the system, recovery and EFI partitions read-only; read the Startup Repair logs and the recovery-environment configuration; install libvshadow's Python bindings into a temporary virtual environment on the rescue system; find four VSS stores on the system volume. Benchmarks show that enumerating block descriptors through the library is too slow for a full export.

**Apply 31** — Walk the VSS catalog and block lists directly from the raw volume.

```js
! rescue-ssh write /tmp/walk.py
# Walk VSS catalog + per-store block-list chains straight from the raw volume (read-only).
import os, struct, uuid, json, array
DEV = "/dev/nvme0n1p3"; PG = BS = 16384
fd = os.open(DEV, os.O_RDONLY)
vh = os.pread(fd, 512, 0x1E00)
# [omitted] Follow catalog pages to each store's block-list chain, collect the
#           original offsets of every descriptor and save them as candidates.
! <EOF>
! rescue-ssh run r
timeout 25 /tmp/venv/bin/python /tmp/walk.py 2>&1
! <EOF>
return r.stdout + r.stderr;

/* Output (selected output)
{ "stores": {
    "<store-1>": { "blocklist_pages": 769,  "descriptors": 375196 },
    "<store-2>": { "blocklist_pages": 321,  "descriptors": 131436 },
    "<store-3>": { "blocklist_pages": 321,  "descriptors": 156433 },
    "<store-4>": { "blocklist_pages": 1457, "descriptors": 705198 } },
  "candidates": 857676,
  "candidate_GiB": 13.09 }
*/
```

The user chooses the earliest snapshot. Rolling back means rewriting about 13 GiB of blocks, not the 1.8 TB that a whole-volume copy would need.

> **Applies 32–36 omitted:** Start an export in a detached process (`setsid nohup`) that reads each candidate block from the snapshot and from the current volume, and writes two delta files to the USB disk: one that restores the snapshot and one that undoes the restore. Poll its log.

**Apply 37** — Confirm the export and its manifest.

```js
const r = await host.run({ on: "rescue-ssh", timeoutMs: 15000 },
  "grep -v ' stores ' /tmp/export.log | tail -2; ls -la /mnt/vt/snaprestore; cat /mnt/vt/snaprestore/manifest.json");
return r.stdout + r.stderr;

/* Output (selected output)
13:25:26 DONE {"candidates": 857676, "changed": 852485, "unchanged": 5191, "secs": 162}
13973934145  restore_snap1.bin
13973934145  undo_current.bin
"target_store": { "index": 0, "created": "2026-10-01 20:48:31", "blocks": 375196 },
"sha256_restore": "...", "sha256_undo": "..."
*/
```

> **Applies 38–44 omitted:** Launch a dry run that places a device-mapper snapshot over the system partition so that every write lands in memory, applies the restore delta through it and mounts the result. Poll it.

**Apply 45** — Read the dry-run result.

```js
const r = await host.run({ on: "rescue-ssh", timeoutMs: 12000 }, "cat /tmp/dryrun.log");
return r.stdout + r.stderr;

/* Output (selected output)
sha ok
pre-check ok: 852485 blocks match undo file
written 852485 blocks in 12s, read-back mismatches: 0
NTFS partition /dev/mapper/c_test was processed successfully.
== hives ==
... 2026-10-01 18:29:54 ... /mnt/test/Windows/System32/config/SOFTWARE
*/
```

The pre-check proves that the disk has not changed since the export, and the hive timestamps match the snapshot time.

**Apply 48** — Read crash-dump headers from the rolled-back view before writing anything.

```js
! rescue-ssh write /tmp/bugcheck.py
import struct, glob, os, sys
for d in sys.argv[1:]:
    for f in sorted(glob.glob(d + "/*.dmp"), key=os.path.getmtime):
        h = open(f, "rb").read(0x60)
        code = struct.unpack_from("<I", h, 0x38)[0]
        print(os.path.basename(f), h[:8], f"0x{code:08X}")
! <EOF>
! rescue-ssh run r
/tmp/venv/bin/python /tmp/bugcheck.py /mnt/test/Windows/Minidump
! <EOF>
return r.stdout;

/* Output (selected output)
100126-21609-01.dmp b'PAGEDU64' 0x00000050
100126-22750-01.dmp b'PAGEDU64' 0x000000F7
100126-21984-01.dmp b'PAGEDU64' 0x000000EF
100126-20812-01.dmp b'PAGEDU64' 0x00000018
100126-21750-01.dmp b'PAGEDU64' 0x000000EF
*/
```

Crashes with five different codes occurred before the snapshot was taken, so a rollback alone may not stop them. The user reports that the CPU has already been replaced and asks to proceed.

> **Applies 49–52 omitted:** Write and launch a restore script that removes the dry-run overlay, refuses to continue while anything holds the partition, verifies the delta's SHA-256 and checks every block against the undo file before writing.

**Apply 53** — Confirm the real write.

```js
const r = await host.run({ on: "rescue-ssh", timeoutMs: 12000 },
  "sed -n '/written/,$p' /tmp/restore.log; ps -o pid,etime,cmd -C python | cut -c1-60");
return r.stdout + r.stderr;

/* Output (selected output)
written 852485 blocks in 8s, read-back mismatches: 0
*/
```

> **Applies 54–68 omitted:** Re-verify the partition from media after dropping caches, and export the boot configuration store with `reged`. The default entry still sends the next boot to WinRE, where the screen was black.

**Apply 69** — Back up the boot configuration and add `bootstatuspolicy IgnoreAllFailures` to the default entry.

```js
! rescue-ssh run r
set -e
B=/mnt/esp/EFI/Microsoft/Boot/BCD
mount -o remount,rw /mnt/esp
cp -p $B /mnt/vt/snaprestore/BCD.before-bootstatuspolicy
# [omitted] Write /tmp/bsp.reg setting element 250000e0 = 1 on the default loader.
reged -I -C $B 'HKEY_LOCAL_MACHINE\BCD00000000' /tmp/bsp.reg
# [omitted] Re-export and diff against the original export.
! <EOF>
return r.stdout + r.stderr;

/* Output (selected output)
regf seq1/seq2 before: (14483, 14483)
regf seq1/seq2 after:  (14483, 14483)
diff vs original export (changed lines):
> [...\Objects\{<default-loader>}\Elements\250000e0]
> "Element"=hex:01,00,00,00,00,00,00,00
*/
```

The workstation boots into Windows and the user starts its own Host.

### Repairing Windows on the workstation (flow B)

**Apply 3** — Start DISM and SFC from the elevated console without waiting for them.

Apply 1 opened the console with `host.ns.admin = await host.open({ on: "windows-pwsh-admin" })`, and apply 2 used it to remove the temporary boot policy.

```js
! host.ns.admin st
$d = 'C:\ProgramData\host-repair'
New-Item -ItemType Directory -Force $d | Out-Null
$cmd = @"
@echo off
echo START %DATE% %TIME% > "$d\status.txt"
dism /Online /Cleanup-Image /RestoreHealth /LogPath:"$d\dism.log" > "$d\dism.out" 2>&1
echo DISM_EXIT=%ERRORLEVEL% %DATE% %TIME% >> "$d\status.txt"
sfc /scannow > "$d\sfc.out" 2>&1
echo SFC_EXIT=%ERRORLEVEL% %DATE% %TIME% >> "$d\status.txt"
"@
Set-Content -Path "$d\run.cmd" -Value $cmd -Encoding ascii
$p = Start-Process cmd.exe -ArgumentList "/c `"$d\run.cmd`"" -WindowStyle Hidden -PassThru
"started pid $($p.Id)"
! <EOF>
return st.stdout + st.stderr;

/* Output (selected output)
started pid <pid>
*/
```

> **Applies 4–39 omitted:** Poll the status file with ordinary `windows-pwsh` runs. While DISM stalls between 62 % and 65 %, inspect CBS logging, Delivery Optimization and network state to confirm that it is downloading repair content rather than hung.

**Apply 40** — Read the final status.

```js
const r = await host.run({ on: "windows-pwsh", timeoutMs: 15000 },
  "Get-Content 'C:\\ProgramData\\host-repair\\status.txt'");
try { host.ns.admin.close(); } catch (e) {}
return r.stdout + r.stderr;

/* Output (selected output)
START ...
DISM_EXIT=0 ...
SFC_EXIT=0 ...
*/
```

Apply 39 had already read `Windows Resource Protection did not find any integrity violations.` from the SFC output.

> **Applies 41–108 omitted:** Restore user data that had been backed up to another disk before the rollback. A robocopy dry run classifies every file; a detached script copies newer files, verifies each copy by SHA-256 and merges three append-only logs (11,495 files, 53.4 GB, one mismatch from a Git cache file that Git deleted after the copy). A safety check then stops the backup cleanup because the backup contains junctions and symbolic links; the agent recreates 12 missing junctions on the system volume and removes the link objects from the backup before the cleanup continues.

### Finding the cause of the recurring crashes (flow A, continued)

The workstation crashes again. The user boots it into WinRE, which connects to Flow A's Host as the profile `winre`. Flow A's own machine has WinDbg installed.

**Apply 103** — Read minidumps from WinRE and decode their headers in JavaScript.

```js
const files = ["<dump-1>.dmp", "<dump-2>.dmp", "<dump-3>.dmp"];
const out = [];
for (const f of files) {
  const u8 = await host.readBytes({ on: "winre" }, "C:\\Windows\\Minidump\\" + f);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  out.push({ f, len: u8.byteLength, sig: String.fromCharCode(...u8.slice(0, 8)),
             code: "0x" + dv.getUint32(0x38, true).toString(16).toUpperCase() });
  host.ns["dmp_" + f] = u8;
}
return out;

/* Output (selected output)
[{ "f": "<dump-1>.dmp", "sig": "PAGEDU64", "code": "0xEF" },
 { "f": "<dump-2>.dmp", "sig": "PAGEDU64", "code": "0xF7" },
 { "f": "<dump-3>.dmp", "sig": "PAGEDU64", "code": "0xEF" }]
*/
```

> **Applies 104–124 omitted:** Write the retained bytes to the local profile with `host.writeBytes` and run `cdb -z ... -c "!analyze -v; q"` there in hidden processes. Copy the event logs the same way and query them with `Get-WinEvent -Path`. The 0xEF crashes name `svchost.exe`; others involve a DAW process and third-party drivers.

**Apply 126** — Enable Driver Verifier for eight third-party drivers through the offline SYSTEM hive.

```js
! winre run w
@echo off
set K=HKLM\OFFSYS\ControlSet001\Control\Session Manager\Memory Management
reg load HKLM\OFFSYS C:\Windows\System32\config\SYSTEM >nul
reg export "%K%" C:\ProgramData\host-repair\verifier\memory-management-before.reg /y >nul && echo backup ok
reg add "%K%" /v VerifyDrivers /t REG_SZ /d "<driver-1>.sys ... <driver-8>.sys" /f >nul && echo VerifyDrivers set
reg add "%K%" /v VerifyDriverLevel /t REG_DWORD /d 0x209BB /f >nul && echo VerifyDriverLevel set
reg unload HKLM\OFFSYS >nul && echo hive unloaded
! <EOF>
return w.stdout + w.stderr;

/* Output (selected output)
backup ok
VerifyDrivers set
VerifyDriverLevel set
hive unloaded
*/
```

> **Applies 127–154 omitted:** The next crash is 0xEF again and leaves no full dump. Set a fixed page file and kernel memory dumps through the offline hive, then run a read-only `chkdsk C:` in WinRE. The first attempts start it as a child of the command session, and it ends with that session before the check finishes.

**Apply 155** — Start the disk check through WMI, as a process independent of the command session.

```js
const r = await host.run({ on: "winre", timeoutMs: 15000 },
  'wmic process call create "cmd /c chkdsk C: > X:\\chkdsk3.txt 2>&1"');
return r.stdout;

/* Output (selected output)
ProcessId = <pid>;
ReturnValue = 0;
*/
```

Apply 168 reads the finished log: `Windows has scanned the file system and found no problems.`

> **Applies 169–189 omitted:** At the user's request, write a bootstrap script to a persistent USB disk. It finds `curl.exe` on the installed Windows, initializes the network with `wpeutil`, downloads the Host Link connector from the LAN Host and launches it through WMI with a reconnect loop.

**Apply 190** — Test the bootstrap under a temporary profile name.

```js
! winre run w
@echo off
set "PATH=X:\windows\system32;X:\windows;X:\windows\System32\Wbem"
call D:\host-link.cmd winre-test
echo rc=%ERRORLEVEL%
! <EOF>
await new Promise(r => setTimeout(r, 8000));
const l = await host.profiles.list();
return { out: w.stdout + w.stderr,
         profiles: l.filter(p => p.connected !== undefined).map(p => ({ on: p.on, connected: p.connected })) };

/* Output (selected output)
[host-link] curl: C:\Windows\System32\curl.exe
[host-link] fetched connect.cmd from <lan-host>
[host-link] launched profile winre-test via <lan-host>, log: D:\host-link-winre-test.log
rc=0
profiles: winre connected=true, winre-test connected=true
*/
```

Apply 191 terminates the temporary connection again.

> **Applies 192–199 omitted:** After another 0xEF, Automatic Repair has produced only a small dump. Its analysis shows Driver Verifier active with all 2,925 pool allocations of the eight drivers in special pool and no violation.

**Apply 200** — Find out what happens to the full dump.

```js
const log = await host.read({ on: "winre" }, "C:\\Windows\\System32\\LogFiles\\Srt\\setupact.log");
const lines = (log.text ?? log).toString().split(/\r?\n/);
// [omitted] Return the lines around CheckCrashInfo and dump extraction.

/* Output (selected output)
CheckCrashInfo: PageFile 0: 'C:\pagefile.sys'
Successfully extracted crash dump from C:\pagefile.sys to ...\Srt\setupmemtmp.dmp.
Successfully converted crash dump to minidump ...\Srt\setupmem.dmp.
Crash 0x000000EF detected
*/
```

Automatic Repair extracts the kernel dump from the page file and keeps only a minidump. The user proposes booting a separate WinPE after the next crash instead, so that the dump is still in the page file.

> **Applies 201–205 omitted:** Copy the debugger directory (191 files, 121 MB) from the local profile to the USB disk with `host.readBytes` and `host.writeBytes`, in loops bounded by the apply deadline, and set `AutoReboot=0` offline so that the crash screen waits for a manual reboot.

**Apply 208** — In WinPE, start `cdb` against the page file in a detached process.

```js
const cmd = [
  "@echo off",
  "set \"_NT_SYMBOL_PATH=srv*E:\\dbg\\symbols*https://msdl.microsoft.com/download/symbols\"",
  "echo start %TIME% > E:\\dbg\\out\\analyze1.status",
  "E:\\dbg\\cdb.exe -z C:\\pagefile.sys -logo E:\\dbg\\out\\analyze1.txt -c \"!analyze -v; .bugcheck; !verifier; ... q\"",
  "echo done %ERRORLEVEL% %TIME% >> E:\\dbg\\out\\analyze1.status"
].join("\r\n");
await host.write({ on: "winpe" }, "E:\\dbg\\run-analyze1.cmd", cmd);
const r = await host.run({ on: "winpe", timeoutMs: 20000 },
  "wmic process call create \"cmd /c E:\\dbg\\run-analyze1.cmd\" | findstr /i \"ProcessId ReturnValue\"");
return r.stdout + r.stderr;

/* Output (selected output)
ProcessId = <pid>;
ReturnValue = 0;
*/
```

> **Applies 209–226 omitted:** Poll the analysis. `cdb` reads `C:\pagefile.sys` as a kernel bitmap dump with user address space for the failed process. The process is an `svchost.exe` that died 88 seconds after starting; its loaded modules include `mpssvc.dll` and `bfe.dll`, the Windows Firewall service.

**Apply 228** — Inspect the faulting thread's exception context.

```js
const P = "<process-object>";
const c = `.process /p /r ${P}; .cxr <context-address>; r rcx,rdx,rip; du @rdx L80; q`;
// [omitted] Write a run script, start it through WMI, wait and return the log section.

/* Output (selected output, with the stack read in apply 227)
ucrtbase!wcsstr+0x62:
  movdqu xmm0,xmmword ptr [rax]   ds:00000000`00000000=????????????????
rcx=0000000000000000  rdx=000001d7`4617a548  ->  "<package-name>"

ucrtbase!wcsstr+0x62
mpssvc!FwMoneisDeleteRules+0x9a
mpssvc!FwMoneisDeleteAppContainer+0x38f
mpssvc!RPC_NetworkIsolationDeleteAppContainer+0x7d
RPCRT4!Invoke+0x73
*/
```

The firewall service searches a null string while deleting an app container's rules.

> **Applies 229–234 omitted:** Export the offline firewall policy, parse its 2,634 rules in JavaScript held on `host.ns`, and compare every rule that matches an app package. Only two user-created rules lack the `Desc` field. A check of the older minidumps finds no user-mode frames that could confirm the same cause for earlier crashes.

**Apply 236** — After backing up the rules in apply 235, add the missing descriptions offline and verify them.

```js
! winpe run w
@echo off
reg import X:\fix-desc.reg 2>&1
set FR=HKLM\OFFSYS\ControlSet001\Services\SharedAccess\Parameters\FirewallPolicy\FirewallRules
reg export "%FR%" X:\fw3.reg /y >nul && echo re-exported
! <EOF>
// [omitted] Parse the re-export and check the four edited rules.
! winpe run v
@echo off
reg unload HKLM\OFFSYS >nul && echo hive unloaded
! <EOF>
return { importOut: w.stdout + w.stderr, check, pkgRulesWithoutDescNow: pkgNoDesc, unload: v.stdout };

/* Output (selected output)
importOut: "The operation completed successfully. re-exported"
check: 4 rules now carry Desc
pkgRulesWithoutDescNow: 0
unload: "hive unloaded"
*/
```

The user recalls that the first crash happened while an app package that these rules matched was updating, which fits the `NetworkIsolationDeleteAppContainer` entry point.

## What this flow demonstrates

The machine under repair changes environment five times: SystemRescue, Windows, WinRE, WinPE and Windows again. Each environment appears as a profile, and the agent keeps the same flow, namespace and reasoning across them. A flow-local SSH profile joined the Host Link profiles in the same flow when a direct transport suited the work better, and long jobs ran as detached processes that the agent polled across applies. Byte-level reads and writes between profiles let the healthy machine analyze artifacts from the offline one, and later move the debugger to the offline machine so that it could analyze a dump that never left its page file.

Destructive steps were preceded by reversible ones: an undo delta, a dry run on a memory-backed overlay, and registry exports before every offline edit. One safety check in the data restore worked as intended, but a later cleanup script reused one variable name in different case; PowerShell treats them as the same variable, and the backup copies of 19 files were deleted. The copies on the restored volume were unaffected.

The history ends with the firewall fix applied offline; it does not show the next boot. The original black screen in WinRE was not explained, and one 0xF7 crash on the new CPU remains unexplained. Tool outputs in the history are stored truncated, so the outputs above are selected rather than complete.

[Back to examples](README.md) · [Back to Host](../../README.md)
