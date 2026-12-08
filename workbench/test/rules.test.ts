import test from "node:test";
import assert from "node:assert/strict";
import { evaluateRule, formatRuleTable, matchRules, parseRuleTable } from "../src/core/rules.ts";
import { decide } from "../src/core/policy.ts";
import { SourceRegistry } from "../src/core/sources.ts";
import { normalizeEvent } from "../src/core/event.ts";
import { loadWorkflow } from "../src/core/workflow.ts";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workflow = loadWorkflow(join(here, "..", "workflows", "example.yaml"));

const ctx = {
  agentMention: "@codex",
  allowedSenders: ["github:team:platform", "github:user:alice"],
  bots: ["github:bot:ci"],
};

function ev(overrides: Record<string, unknown> = {}) {
  return normalizeEvent({
    source: "github.webhook",
    type: "issue_comment",
    sender: "github:team:platform",
    repo: "acme/payments",
    title: "checkout 502",
    body: "@codex 帮忙修一下",
    labels: ["bug"],
    paths: ["src/checkout.ts"],
    ...overrides,
  } as never);
}

test("规则支持比较、集合、glob 与逻辑组合", () => {
  const e = ev();
  assert.equal(evaluateRule("sender == 'github:team:platform'", e, ctx), true);
  assert.equal(evaluateRule("sender != 'github:team:platform'", e, ctx), false);
  assert.equal(evaluateRule("sender in ['github:team:platform', 'github:user:alice']", e, ctx), true);
  assert.equal(evaluateRule("sender in allowlist", e, ctx), true);
  assert.equal(evaluateRule("labels contains 'bug'", e, ctx), true);
  assert.equal(evaluateRule("paths match 'src/**'", e, ctx), true);
  assert.equal(evaluateRule("paths match 'docs/**'", e, ctx), false);
  assert.equal(evaluateRule("mentions_agent", e, ctx), true);
  assert.equal(evaluateRule("not mentions_agent", ev({ body: "普通评论" }), ctx), true);
  assert.equal(evaluateRule("is_bot", ev({ sender: "github:bot:ci" }), ctx), true);
  assert.equal(evaluateRule("is_bot", e, ctx), false);
  assert.equal(evaluateRule("sender in allowlist and mentions_agent", e, ctx), true);
  // 名单内但没有明确 @ 机器人：属于推断候选，不是明确请求
  assert.equal(evaluateRule("sender in allowlist and not mentions_agent", ev({ body: "hi" }), ctx), true);
  assert.equal(evaluateRule("(sender in allowlist or is_bot) and mentions_agent", e, ctx), true);
  assert.equal(evaluateRule("type == 'issue_comment' and repo == 'acme/payments'", e, ctx), true);
});

test("非法规则表达式会报错", () => {
  assert.throws(() => evaluateRule("contains 'x'", ev(), ctx), /Invalid rule expression/);
  assert.throws(() => evaluateRule("sender == ", ev(), ctx), /Missing comparison value/);
  assert.throws(() => evaluateRule("nope == 'x'", ev(), ctx), /Unknown field/);
});

test("mentions_agent 认 IM 的点名标记（无需正文出现 @）", () => {
  const imEvent = normalizeEvent({
    source: "im.slack",
    type: "message",
    sender: "slack:team:platform",
    repo: "team-eng",
    body: "hey, can you look at this?",
    labels: ["mentions-agent"],
    id: "m9",
  } as never);
  assert.equal(evaluateRule("mentions_agent", imEvent, ctx), true);
  assert.equal(evaluateRule("mentions_agent", ev({ body: "no mention here" }), ctx), false);
});

test("否定运算符：not contains / not in / not matches", () => {
  const e = ev();
  assert.equal(evaluateRule("not labels contains 'docs'", e, ctx), true);
  assert.equal(evaluateRule("not labels contains 'bug'", e, ctx), false);
  assert.equal(evaluateRule("not sender in allowlist", e, ctx), false);
  assert.equal(evaluateRule("not sender in ['github:user:stranger']", e, ctx), true);
  assert.equal(evaluateRule("not paths match 'docs/**'", e, ctx), true);
  assert.equal(evaluateRule("not paths match 'src/**'", e, ctx), false);
});

test("非法规则在保存时被拦下", () => {
  const registry = new SourceRegistry();
  assert.throws(() => registry.add({ type: "x", rules: [{ when: "sender ==", effect: "accept" }] }), /Invalid rule condition/);
  assert.throws(() => registry.update("y", { rules: [{ when: "sender in", effect: "accept" }] }), /Invalid rule condition/);
});

test("规则表：自上而下，第一条命中即决定", () => {
  const rules = [
    { when: "sender in allowlist and mentions_agent", effect: "accept" as const, name: "名单内" },
    { when: "mentions_agent", effect: "infer" as const, name: "名单外" },
  ];
  assert.equal(matchRules(rules, ev(), ctx)?.effect, "accept");
  assert.equal(matchRules(rules, ev({ sender: "github:user:stranger" }), ctx)?.effect, "infer");
  assert.equal(matchRules(rules, ev({ sender: "github:user:stranger", body: "没提到" }), ctx), undefined);
});

test("规则表文本格式：条件 | 效果 | 名称", () => {
  const rules = parseRuleTable("mentions_agent | accept | 明确请求\n# 注释行\nis_bot | ignore | 机器人");
  assert.equal(rules.length, 2);
  assert.equal(rules[0].effect, "accept");
  assert.equal(rules[1].name, "机器人");
  assert.equal(formatRuleTable(rules), "mentions_agent | accept | 明确请求\nis_bot | ignore | 机器人");
  assert.throws(() => parseRuleTable("mentions_agent | maybe"), /accept \/ infer \/ ignore/);
});

test("策略判定优先走事件源规则表", () => {
  const registry = new SourceRegistry();
  registry.add({
    type: "github.webhook",
    events: ["issue_comment"],
    agentMention: "@codex",
    allowedSenders: ["github:team:platform"],
    bots: ["github:bot:ci"],
    rules: [
      { when: "sender in allowlist and mentions_agent", effect: "accept", name: "名单内" },
      { when: "mentions_agent", effect: "infer", name: "名单外" },
      { when: "is_bot", effect: "ignore", name: "机器人" },
    ],
  });

  const accepted = decide(workflow, ev(), registry);
  assert.equal(accepted.mode, "authorized");
  assert.equal(accepted.strength, "explicit");
  assert.equal(accepted.denied, false);
  assert.ok(accepted.reason.includes("名单内"));

  const inferred = decide(workflow, ev({ sender: "github:user:stranger" }), registry);
  assert.equal(inferred.mode, "unknown_sender");
  assert.equal(inferred.strength, "inferred");

  const bot = decide(workflow, ev({ sender: "github:bot:ci", body: "CI 通过" }), registry);
  assert.equal(bot.denied, true);
  assert.equal(bot.strength, "not_admitted");
});

test("没有规则表时回落到授权名单", () => {
  const registry = new SourceRegistry();
  registry.add({ type: "github.webhook", events: ["issue_comment"] });
  const d = decide(workflow, ev(), registry);
  assert.equal(d.mode, "authorized");
  assert.equal(d.strength, "explicit");
});
