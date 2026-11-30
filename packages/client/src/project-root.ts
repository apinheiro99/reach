// The Server owns which directory a project exposes; the Client only proves it is an existing directory on this host and
// pins its real location. What the process may do there is bounded by the OS account, and every operation stays confined
// to that root by the filesystem path policy.
import { realpathSync, statSync } from "node:fs";
import { FsError } from "@reach-mcp/shared/filesystem";
import { EffectiveProjectPolicy } from "@reach-mcp/shared/wire";

/** Returns the policy with `physical_root` replaced by its canonical path, or throws NOT_FOUND / NOT_DIRECTORY. */
export function acceptEffectivePolicy(policy: unknown): EffectiveProjectPolicy {
  const parsed = EffectiveProjectPolicy.parse(policy);
  let real: string;
  try {
    real = realpathSync(parsed.physical_root);
    if (!statSync(real).isDirectory()) throw new FsError("NOT_DIRECTORY", "project root is not a directory");
  } catch (err) {
    if (err instanceof FsError) throw err;
    throw new FsError("NOT_FOUND", "project root does not exist");
  }
  return { ...parsed, physical_root: real };
}
