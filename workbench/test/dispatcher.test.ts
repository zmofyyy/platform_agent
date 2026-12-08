import test from "node:test";
import assert from "node:assert/strict";
import { evaluateCondition, route } from "../src/core/dispatcher.ts";
import { normalizeEvent } from "../src/core/event.ts";
import { loadWorkflow } from "../src/core/workflow.ts";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workflow = loadWorkflow(join(here, "..", "workflows", "example.yaml"));

const bug = normalizeEvent({
  source: "github.webhook",
  type: "issue_comment",
  sender: "github:team:platform",
  repo: "acme/payments",
  labels: ["bug"],
  paths: ["src/checkout.ts"],
});
const docs = normalizeEvent({
  source: "github.webhook",
  type: "issue_comment",
  sender: "github:team:platform",
  repo: "acme/docs",
  labels: ["docs"],
  paths: ["docs/deploy.md"],
});

test("条件表达式：contains / match / 逻辑与", () => {
  assert.equal(evaluateCondition("labels contains 'bug' && paths match 'src/**'", bug), true);
  assert.equal(evaluateCondition("labels contains 'bug' && paths match 'docs/**'", bug), false);
  assert.equal(evaluateCondition("labels contains 'docs'", docs), true);
  assert.equal(evaluateCondition("not labels contains 'docs'", docs), false);
});

test("路由命中规则后按步骤顺序展开角色", () => {
  const assigned = route(workflow, bug);
  assert.deepEqual(assigned.map((a) => a.role), ["planner", "implementer", "reviewer"]);
});

test("文档类任务走 docs 规则", () => {
  const assigned = route(workflow, docs);
  assert.deepEqual(assigned.map((a) => a.role), ["implementer"]);
});

test("无规则命中时走 default", () => {
  const other = normalizeEvent({
    source: "github.webhook",
    type: "issue_comment",
    sender: "github:team:platform",
    labels: ["chore"],
  });
  const assigned = route(workflow, other);
  assert.deepEqual(assigned.map((a) => a.role), ["planner"]);
});
