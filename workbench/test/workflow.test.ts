import test from "node:test";
import assert from "node:assert/strict";
import { parseWorkflow } from "../src/core/workflow.ts";

const base = `
id: wf
name: 测试工作流
enabled: true
policy:
  sender:
    allow: ["a"]
    unknown: hold_for_approval
  mode: authorized
  approvalPolicy: onRequest
  approvalsReviewer: user
  sandbox:
    type: workspaceWrite
agents:
  - role: planner
    instructions: "只读分析"
routing:
  default: [planner]
steps:
  - id: plan
    agent: planner
delivery:
  - type: workbench.inbox
`;

test("解析合法工作流", () => {
  const wf = parseWorkflow(base, "test");
  assert.equal(wf.id, "wf");
  assert.equal(wf.routing.threadPolicy, "persistent_per_conversation");
  assert.equal(wf.policy.sandbox.type, "workspaceWrite");
});

test("步骤引用未定义角色时报错", () => {
  const bad = base.replace("agent: planner", "agent: missing");
  assert.throws(() => parseWorkflow(bad, "test"), /unknown role/);
});

test("非法 mode 被拦截", () => {
  const bad = base.replace("mode: authorized", "mode: whatever");
  assert.throws(() => parseWorkflow(bad, "test"), /invalid policy.mode/);
});

test("YAML 语法错误有明确提示", () => {
  assert.throws(() => parseWorkflow("id: [unclosed", "test"), /YAML parse failed/);
});
