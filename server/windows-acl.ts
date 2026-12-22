/**
 * G3-05: best-effort Windows ACL hardening for the local token discovery files
 * (`account-provider.json`, `runtime-endpoint.json`).
 *
 * On Windows, Node's `open(..., 0o600)` only affects the read-only attribute — it does NOT set a
 * DACL, so a token file inherits its parent directory's ACL. Under the default user-private
 * `~/.paseo` that inheritance carries no broad principal, but a `PASEO_HOME` placed in a shared
 * directory (e.g. a workspace granting `Authenticated Users: M`) would expose the discovery token
 * to other authenticated users, who could then dial the local pipe and request agy credentials.
 *
 * This hardening grants the CURRENT user explicit full control FIRST and only then removes
 * inheritance, so stripping inherited ACEs can never lock the plugin out of its own token file.
 * It is strictly best-effort: any failure logs one sanitized warn and falls back to the inherited
 * ACL (the default path is never blocked). Arguments are an explicit array passed to `execFile`
 * (no shell, no string concatenation) so a path/user name can never inject shell metacharacters.
 */
import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type AclRunner = (file: string, args: readonly string[]) => Promise<unknown>;

const defaultRunner: AclRunner = (file, args) =>
  execFileAsync("icacls", [file, ...args], { windowsHide: true, timeout: 5_000 });

/** The current user as an icacls-grantable identity (DOMAIN\\user when a domain is present). */
export function currentUserAce(): string | null {
  try {
    const name = userInfo().username;
    if (!name) return null;
    const domain = process.env.USERDOMAIN;
    return domain && domain.toUpperCase() !== name.toUpperCase() ? `${domain}\\${name}` : name;
  } catch {
    return null;
  }
}

/** Only the errno/code is logged — never raw icacls stderr (which can echo paths/user names). */
export function safeAclFailure(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^E[A-Z0-9_]{1,30}$/.test(code)) return "code=" + code;
  const exit = (error as { code?: unknown } | null)?.code;
  return typeof exit === "number" ? "exit=" + exit : "icacls-unavailable";
}

/**
 * Harden one token file's DACL on Windows. No-op on other platforms. Never throws: a hardening
 * failure is a sanitized warn and the file keeps its inherited ACL (best-effort, non-blocking).
 * `runner` is injectable for deterministic tests; production uses icacls via execFile.
 */
export async function hardenWindowsTokenFile(file: string, runner: AclRunner = defaultRunner): Promise<void> {
  if (process.platform !== "win32") return;
  const user = currentUserAce();
  if (!user) return;
  try {
    // Grant explicit full control to the current user BEFORE removing inheritance, so the plugin
    // (the file owner) always retains access even if the inheritance strip is the only surviving ACE.
    await runner(file, ["/grant:r", `${user}:(F)`]);
    await runner(file, ["/inheritance:r"]);
  } catch (error) {
    console.warn("[antigravity-accounts] token file ACL hardening skipped (best-effort): " + safeAclFailure(error));
  }
}
