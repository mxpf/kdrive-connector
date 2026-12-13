import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Windows PowerShell provides the .NET Framework overload that installs the
// protected ACL at creation. Never repair an existing directory in place.
const windowsDirectory = `
$ErrorActionPreference = 'Stop'
$p = $env:TRANSFER_DIRECTORY
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
if ([IO.Directory]::Exists($p)) {
  if ($env:TRANSFER_MODE -eq 'temporary') { exit 1 }
} elseif ($env:TRANSFER_MODE -ne 'verify') {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($user)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $user, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
  [void][IO.Directory]::CreateDirectory($p, $acl)
}
if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
$acl = [IO.Directory]::GetAccessControl($p)
$rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $user -or
    $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $user -or
    $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl' -or
    $rules[0].InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or
    $rules[0].PropagationFlags -ne 'None') { exit 1 }
'private'
`;

async function windowsPrivate(directory: string, mode: "temporary" | "journal" | "verify") {
  const root = process.env.SystemRoot!;
  const shell = path.join(root, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const result = await run(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsDirectory], {
    windowsHide: true, timeout: 10_000,
    env: { SystemRoot: root, TRANSFER_DIRECTORY: path.resolve(directory), TRANSFER_MODE: mode },
  }).catch(() => undefined);
  if (result?.stdout.trim() !== "private") throw new Error("PRIVATE_DIRECTORY_REQUIRED");
}

export async function privateTemporaryDirectory(prefix: string) {
  if (process.platform !== "win32") return mkdtemp(prefix);
  if (!(await lstat(path.dirname(prefix))).isDirectory()) throw new Error("PRIVATE_DIRECTORY_REQUIRED");
  const directory = prefix + randomUUID();
  await windowsPrivate(directory, "temporary");
  return directory;
}

export async function privateJournalDirectory(directory: string, create: boolean) {
  if (process.platform === "win32") return windowsPrivate(directory, create ? "journal" : "verify");
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Error("PRIVATE_DIRECTORY_REQUIRED");
}
