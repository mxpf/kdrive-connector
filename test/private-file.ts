import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";

export async function assertPrivateFile(filename: string) {
  const directory = path.dirname(filename);
  if (process.platform !== "win32") {
    assert.equal((await stat(filename)).mode & 0o777, 0o600);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    return;
  }
  // Inspect both objects independently, including the ACL inherited by the final file.
  const result = execFileSync(path.join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", `
      $ErrorActionPreference = 'Stop'
      $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      foreach ($item in $env:CHECK_DIR, $env:CHECK_FILE) {
        $acl = if ($item -eq $env:CHECK_DIR) { [IO.Directory]::GetAccessControl($item) } else { [IO.File]::GetAccessControl($item) }
        $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
        if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $user -or
            $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') { exit 1 }
        if ($item -eq $env:CHECK_DIR -and !$acl.AreAccessRulesProtected) { exit 1 }
      }
      'private'
    `], { windowsHide: true, encoding: "utf8", env: { SystemRoot: process.env.SystemRoot, CHECK_DIR: directory, CHECK_FILE: filename } });
  assert.equal(result.trim(), "private");
}
