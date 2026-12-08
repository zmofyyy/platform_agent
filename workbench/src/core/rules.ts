import type { NormalizedEvent } from "./event.ts";

export type RuleEffect = "accept" | "infer" | "ignore";

export interface Rule {
  name?: string;
  when: string;
  effect: RuleEffect;
}

export interface RuleContext {
  agentMention?: string;
  allowedSenders?: string[];
  bots?: string[];
}

export interface RuleOutcome {
  effect: RuleEffect;
  rule: Rule;
  reason: string;
}

type Token =
  | { kind: "ident"; value: string }
  | { kind: "string"; value: string }
  | { kind: "op"; value: string }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "lbracket" }
  | { kind: "rbracket" }
  | { kind: "comma" };

const OPERATORS = ["==", "!=", "contains", "not contains", "matches", "not matches", "in", "not in"];

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === "(") { tokens.push({ kind: "lparen" }); i += 1; continue; }
    if (ch === ")") { tokens.push({ kind: "rparen" }); i += 1; continue; }
    if (ch === "[") { tokens.push({ kind: "lbracket" }); i += 1; continue; }
    if (ch === "]") { tokens.push({ kind: "rbracket" }); i += 1; continue; }
    if (ch === ",") { tokens.push({ kind: "comma" }); i += 1; continue; }
    if (ch === "\"" || ch === "'") {
      const quote = ch;
      let value = "";
      i += 1;
      while (i < input.length && input[i] !== quote) {
        if (input[i] === "\\" && i + 1 < input.length) { value += input[i + 1]; i += 2; continue; }
        value += input[i];
        i += 1;
      }
      i += 1;
      tokens.push({ kind: "string", value });
      continue;
    }
    if (ch === "=" && input[i + 1] === "=") { tokens.push({ kind: "op", value: "==" }); i += 2; continue; }
    if (ch === "!" && input[i + 1] === "=") { tokens.push({ kind: "op", value: "!=" }); i += 2; continue; }
    if (ch === "&" && input[i + 1] === "&") { tokens.push({ kind: "op", value: "and" }); i += 2; continue; }
    if (ch === "|" && input[i + 1] === "|") { tokens.push({ kind: "op", value: "or" }); i += 2; continue; }
    if (ch === "!" && input[i + 1] !== "=") { tokens.push({ kind: "op", value: "not" }); i += 1; continue; }
    if (/[a-zA-Z_]/.test(ch)) {
      let value = "";
      while (i < input.length && /[a-zA-Z0-9_.@\-]/.test(input[i])) { value += input[i]; i += 1; }
      const lower = value.toLowerCase();
      if (lower === "not") {
        const compound = /^\s+(contains|matches|match|in)\b/.exec(input.slice(i));
        if (compound) {
          tokens.push({ kind: "op", value: "not " + compound[1] });
          i += compound[0].length;
        } else {
          tokens.push({ kind: "op", value: "not" });
        }
        continue;
      }
      if (lower === "and" || lower === "or" || lower === "in" || lower === "contains") {
        tokens.push({ kind: "op", value: lower });
        continue;
      }
      if (lower === "match" || lower === "matches") {
        tokens.push({ kind: "op", value: "matches" });
        continue;
      }
      tokens.push({ kind: "ident", value: lower });
      continue;
    }
    throw new Error("Cannot parse rule character: " + ch);
  }
  return tokens;
}

type Node =
  | { type: "and"; left: Node; right: Node }
  | { type: "or"; left: Node; right: Node }
  | { type: "not"; expr: Node }
  | { type: "cmp"; field: string; op: string; value: string | string[] };

class Parser {
  #pos = 0;
  #tokens: Token[];

  constructor(tokens: Token[]) {
    this.#tokens = tokens;
  }

  parse(): Node {
    const node = this.#or();
    if (this.#pos < this.#tokens.length) throw new Error("Unexpected trailing content in rule expression");
    return node;
  }

  #peek(): Token | undefined { return this.#tokens[this.#pos]; }

  #or(): Node {
    let left = this.#and();
    for (;;) {
      const t = this.#peek();
      if (t && t.kind === "op" && t.value === "or") { this.#pos += 1; left = { type: "or", left, right: this.#and() }; continue; }
      return left;
    }
  }

  #and(): Node {
    let left = this.#not();
    for (;;) {
      const t = this.#peek();
      if (t && t.kind === "op" && t.value === "and") { this.#pos += 1; left = { type: "and", left, right: this.#not() }; continue; }
      return left;
    }
  }

  #not(): Node {
    const t = this.#peek();
    if (t && t.kind === "op" && t.value === "not") { this.#pos += 1; return { type: "not", expr: this.#not() }; }
    return this.#primary();
  }

  #primary(): Node {
    const t = this.#peek();
    if (!t) throw new Error("Incomplete rule expression");
    if (t.kind === "lparen") {
      this.#pos += 1;
      const node = this.#or();
      const close = this.#peek();
      if (!close || close.kind !== "rparen") throw new Error("Missing closing parenthesis");
      this.#pos += 1;
      return node;
    }
    if (t.kind === "ident") {
      this.#pos += 1;
      const opToken = this.#peek();
      if (!opToken || opToken.kind !== "op" || !OPERATORS.includes(opToken.value)) {
        // bare boolean field, e.g. mentions_agent / is_bot / allowlist
        return { type: "cmp", field: t.value, op: "truthy", value: "true" };
      }
      this.#pos += 1;
      const op = opToken.value;
      let value: string | string[];
      const valueToken = this.#peek();
      if (!valueToken) throw new Error("Missing comparison value");
      if (valueToken.kind === "lbracket") {
        this.#pos += 1;
        const items: string[] = [];
        for (;;) {
          const item = this.#peek();
          if (!item || (item.kind !== "string" && item.kind !== "ident")) throw new Error("Lists may only contain strings");
          items.push(item.value);
          this.#pos += 1;
          const next = this.#peek();
          if (next && next.kind === "comma") { this.#pos += 1; continue; }
          break;
        }
        const close = this.#peek();
        if (!close || close.kind !== "rbracket") throw new Error("Missing closing bracket");
        this.#pos += 1;
        value = items;
      } else if (valueToken.kind === "string" || valueToken.kind === "ident") {
        this.#pos += 1;
        value = valueToken.value;
      } else {
        throw new Error("Invalid comparison value");
      }
      return { type: "cmp", field: t.value, op, value };
    }
    throw new Error("Invalid rule expression");
  }
}

/* ---------------- evaluation ---------------- */

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^$()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp("^" + escaped + "$", "i");
}

function fieldValues(field: string, event: NormalizedEvent, ctx: RuleContext): { strings: string[] } {
  switch (field) {
    case "sender": return { strings: [event.sender] };
    case "source": return { strings: [event.source] };
    case "type": return { strings: [event.type] };
    case "repo": return { strings: event.repo ? [event.repo] : [] };
    case "title": return { strings: event.title ? [event.title] : [] };
    case "body": return { strings: [event.body] };
    case "text": return { strings: [(event.title ?? "") + " " + event.body] };
    case "label":
    case "labels": return { strings: event.labels };
    case "path":
    case "paths": return { strings: event.paths };
    case "mentions":
    case "mentions_agent": {
      // IM messages can carry an explicit mention flag instead of the text
      if (event.labels.includes("mentions-agent")) return { strings: ["mentions-agent"] };
      const mention = ctx.agentMention;
      if (!mention) return { strings: [] };
      const text = ((event.title ?? "") + " " + event.body).toLowerCase();
      return { strings: text.includes(mention.toLowerCase()) ? [mention] : [] };
    }
    case "is_bot": {
      const bots = ctx.bots ?? [];
      return { strings: bots.includes(event.sender) ? [event.sender] : [] };
    }
    case "allowed":
    case "allowlist": {
      const allowed = ctx.allowedSenders ?? [];
      return { strings: allowed.includes(event.sender) ? [event.sender] : [] };
    }
    default: throw new Error("Unknown field: " + field);
  }
}

function evalNode(node: Node, event: NormalizedEvent, ctx: RuleContext): boolean {
  if (node.type === "and") return evalNode(node.left, event, ctx) && evalNode(node.right, event, ctx);
  if (node.type === "or") return evalNode(node.left, event, ctx) || evalNode(node.right, event, ctx);
  if (node.type === "not") return !evalNode(node.expr, event, ctx);

  const values = fieldValues(node.field, event, ctx);
  const list = Array.isArray(node.value) ? node.value : [node.value];
  const op = node.op;

  if (op === "truthy") return values.strings.length > 0;

  if (op === "==" || op === "!=") {
    const hit = values.strings.some((v) => list.some((x) => v.toLowerCase() === x.toLowerCase()));
    return op === "==" ? hit : !hit;
  }
  if (op === "contains" || op === "not contains") {
    const hit = values.strings.some((v) => list.some((x) => v.toLowerCase().includes(x.toLowerCase())));
    return op === "contains" ? hit : !hit;
  }
  if (op === "matches" || op === "not matches") {
    const hit = values.strings.some((v) => list.some((x) => globToRegExp(x).test(v)));
    return op === "matches" ? hit : !hit;
  }
  if (op === "in" || op === "not in") {
    // keywords expand to the context sets: in allowlist / in bots
    const expanded = list.flatMap((x) => {
      const key = x.toLowerCase();
      if (key === "allowlist" || key === "allowed") return ctx.allowedSenders ?? [];
      if (key === "bots") return ctx.bots ?? [];
      return [x];
    });
    const hit = values.strings.some((v) => expanded.some((x) => v.toLowerCase() === x.toLowerCase()));
    return op === "in" ? hit : !hit;
  }
  throw new Error("Unknown operator: " + op);
}

/** Parse-only validation, used before a rule is stored. */
export function validateRule(when: string): void {
  new Parser(tokenize(when)).parse();
}

export function evaluateRule(when: string, event: NormalizedEvent, ctx: RuleContext): boolean {
  const node = new Parser(tokenize(when)).parse();
  return evalNode(node, event, ctx);
}

export function matchRules(rules: Rule[], event: NormalizedEvent, ctx: RuleContext): RuleOutcome | undefined {
  for (const rule of rules) {
    if (evaluateRule(rule.when, event, ctx)) {
      return { effect: rule.effect, rule, reason: rule.name ?? rule.when };
    }
  }
  return undefined;
}

export function formatRuleTable(rules: Rule[]): string {
  return rules.map((r) => [r.when, r.effect, r.name ?? ""].join(" | ")).join("\n");
}

export function parseRuleTable(text: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("|").map((p) => p.trim());
    if (parts.length < 2) {
      throw new Error("Rule line must be: condition | effect(accept/infer/ignore) [| name]: " + line);
    }
    const effect = parts[1].toLowerCase();
    if (effect !== "accept" && effect !== "infer" && effect !== "ignore") {
      throw new Error("Rule effect must be accept / infer / ignore: " + line);
    }
    rules.push({ when: parts[0], effect, name: parts[2] || undefined });
  }
  return rules;
}
