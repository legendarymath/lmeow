import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PackError } from './pe.ts';

// Puts a file into a Windows program as an RCDATA resource, with the Win32 resource calls.
// This is what postject does on Windows. Node finds the blob by this type and name.
export const RESOURCE_NAME = 'NODE_SEA_BLOB';

// The script goes in as -EncodedCommand, so no execution policy is touched,
// and the paths go in as environment variables, so no command string is built from them.
const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LmeowRes {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr BeginUpdateResourceW(string file, bool deleteExisting);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool UpdateResourceW(IntPtr h, IntPtr type, string name, ushort lang, byte[] data, uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool EndUpdateResourceW(IntPtr h, bool discard);
  public static void Put(string file, ushort type, string name, ushort lang, byte[] data) {
    IntPtr h = BeginUpdateResourceW(file, false);
    if (h == IntPtr.Zero) throw new Exception("BeginUpdateResource failed, error " + Marshal.GetLastWin32Error());
    if (!UpdateResourceW(h, (IntPtr)type, name, lang, data, (uint)data.Length)) {
      int e = Marshal.GetLastWin32Error();
      EndUpdateResourceW(h, true);
      throw new Exception("UpdateResource failed, error " + e);
    }
    if (!EndUpdateResourceW(h, false)) throw new Exception("EndUpdateResource failed, error " + Marshal.GetLastWin32Error());
  }
}
'@
$data = [System.IO.File]::ReadAllBytes($env:LMEOW_PACK_DATA)
[LmeowRes]::Put($env:LMEOW_PACK_EXE, [uint16]$env:LMEOW_PACK_TYPE, $env:LMEOW_PACK_NAME, [uint16]$env:LMEOW_PACK_LANG, $data)
'ok'
`;

export function putResource(exe: string, data: string, type: number, name: string, lang = 0): void {
  const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const out = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], {
    env: { ...process.env, LMEOW_PACK_EXE: exe, LMEOW_PACK_DATA: data, LMEOW_PACK_TYPE: String(type), LMEOW_PACK_NAME: name, LMEOW_PACK_LANG: String(lang) },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!out.trim().endsWith('ok')) throw new PackError(`Putting the resource into the program did not finish: ${out.trim()}`);
}

export interface ResourceOp {
  type: number;
  // A number for a numbered resource, text for a named one.
  name: number | string;
  lang: number;
  // The file whose bytes go in. null takes the resource out.
  file: string | null;
}

// The plan goes in as a JSON file and the paths as environment variables, as above.
const BATCH = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LmeowResBatch {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr BeginUpdateResourceW(string file, bool deleteExisting);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "UpdateResourceW")]
  public static extern bool ByName(IntPtr h, IntPtr type, string name, ushort lang, byte[] data, uint size);
  [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "UpdateResourceW")]
  public static extern bool ById(IntPtr h, IntPtr type, IntPtr name, ushort lang, byte[] data, uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool EndUpdateResourceW(IntPtr h, bool discard);
}
'@
$ops = Get-Content -LiteralPath $env:LMEOW_PACK_PLAN -Raw | ConvertFrom-Json
$h = [LmeowResBatch]::BeginUpdateResourceW($env:LMEOW_PACK_EXE, $false)
if ($h -eq [IntPtr]::Zero) { throw 'BeginUpdateResource failed' }
foreach ($op in $ops) {
  $data = $null
  $size = 0
  if ($op.file) { $data = [System.IO.File]::ReadAllBytes($op.file); $size = $data.Length }
  if ($op.name -is [string]) { $ok = [LmeowResBatch]::ByName($h, [IntPtr][int]$op.type, $op.name, [uint16]$op.lang, $data, [uint32]$size) }
  else { $ok = [LmeowResBatch]::ById($h, [IntPtr][int]$op.type, [IntPtr][int]$op.name, [uint16]$op.lang, $data, [uint32]$size) }
  if (-not $ok) {
    $e = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    [void][LmeowResBatch]::EndUpdateResourceW($h, $true)
    throw "UpdateResource failed for type $($op.type) name $($op.name), error $e"
  }
}
if (-not [LmeowResBatch]::EndUpdateResourceW($h, $false)) { throw 'EndUpdateResource failed' }
'ok'
`;

// Puts in, replaces and takes out several resources of a Windows program in one go.
export function updateResources(exe: string, ops: ResourceOp[], planFile: string): void {
  writeFileSync(planFile, JSON.stringify(ops));
  const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const out = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(BATCH, 'utf16le').toString('base64')], {
    env: { ...process.env, LMEOW_PACK_EXE: exe, LMEOW_PACK_PLAN: planFile },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!out.trim().endsWith('ok')) throw new PackError(`Changing the program's resources did not finish: ${out.trim()}`);
}
