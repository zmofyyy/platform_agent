import test from "node:test";
import assert from "node:assert/strict";
import { decide } from "../src/core/policy.ts";
import { normalizeEvent } from "../src/core/event.ts";
import { loadWorkflow } from "../src/core/workflow.ts";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workflow = loadWorkflow(join(here, "..", "workflows", "example.yaml"));

function event(sender: string) {
  return normalizeEvent({
    source: "github.webhook",
    type: "issue_comment",
    sender,
    repo: "acme/payments",
    body: "hello",
    labels: ["bug"],
  });
}

test("授权发送者 → authorized 档", () => {
  const d = decide(workflow, event("github:team:platform"));
  assert.equal(d.mode, "authorized");
  assert.equal(d.denied, false);
  assert.equal(d.approvalPolicy, "onRequest");
  assert.equal(d.sandbox.type, "workspaceWrite");
});

test("未知发送者 → unknown_sender 档，只读沙箱", () => {
  const d = decide(workflow, event("github:user:whoever"));
  assert.equal(d.mode, "unknown_sender");
  assert.equal(d.denied, false);
  assert.equal(d.approvalPolicy, "untrusted");
  assert.equal(d.sandbox.type, "readOnly");
});

test("观察模式覆盖授权名单", () => {
  const observed = { ...workflow, policy: { ...workflow.policy, mode: "observe" as const } };
  const d = decide(observed, event("github:team:platform"));
  assert.equal(d.mode, "observe");
  assert.equal(d.approvalPolicy, "never");
  assert.equal(d.sandbox.type, "readOnly");
});

test("未知发送者策略为 reject 时直接拒绝", () => {
  const strict = {
    ...workflow,
    policy: { ...workflow.policy, sender: { allow: [], unknown: "reject" as const } },
  };
  const d = decide(strict, event("github:user:whoever"));
  assert.equal(d.denied, true);
});

test("工作流停用时拒绝一切", () => {
  const off = { ...workflow, enabled: false };
  const d = decide(off, event("github:team:platform"));
  assert.equal(d.denied, true);
});
