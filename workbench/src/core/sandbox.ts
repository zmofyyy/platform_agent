import type { ConfigSandbox } from "./wire.ts";

/** Sandbox used by the policy engine (workflow-facing shape). */
export type Sandbox = ConfigSandbox;

export function readOnlySandbox(): Sandbox {
  return { type: "readOnly", networkAccess: false };
}

export function workspaceWriteSandbox(writableRoots: string[] = ["."]): Sandbox {
  return { type: "workspaceWrite", writableRoots, networkAccess: false };
}
