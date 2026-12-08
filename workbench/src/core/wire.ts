import type { AskForApproval, SandboxMode, SandboxPolicy } from "../appserver/types.ts";

/** Readable policy values used in workflow YAML. */
export type ConfigApprovalPolicy = "untrusted" | "onRequest" | "never";

/** Readable sandbox used in workflow YAML. */
export type ConfigSandbox =
  | { type: "readOnly"; networkAccess?: boolean }
  | { type: "workspaceWrite"; writableRoots?: string[]; networkAccess?: boolean }
  | { type: "dangerFullAccess" };

/** YAML value -> wire value. The protocol spells it `on-request`. */
export function toWireApprovalPolicy(policy: ConfigApprovalPolicy): AskForApproval {
  switch (policy) {
    case "untrusted": return "untrusted";
    case "never": return "never";
    case "onRequest": return "on-request";
    default: return "never";
  }
}

/** thread/start takes a sandbox *mode* string, not the policy object. */
export function toWireSandboxMode(sandbox: ConfigSandbox): SandboxMode {
  switch (sandbox.type) {
    case "readOnly": return "read-only";
    case "workspaceWrite": return "workspace-write";
    case "dangerFullAccess": return "danger-full-access";
    default: return "read-only";
  }
}

/** turn/start takes the full sandbox policy object. */
export function toWireSandboxPolicy(sandbox: ConfigSandbox): SandboxPolicy {
  switch (sandbox.type) {
    case "workspaceWrite":
      return {
        type: "workspaceWrite",
        writableRoots: sandbox.writableRoots ?? [],
        networkAccess: sandbox.networkAccess ?? false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };
    case "dangerFullAccess":
      return { type: "dangerFullAccess" };
    case "readOnly":
    default:
      return { type: "readOnly", networkAccess: sandbox.networkAccess ?? false };
  }
}
