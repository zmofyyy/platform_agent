#!/usr/bin/env node
/**
 * Mock IM CLI for the polling source:
 *   node scripts/mock-im-cli.ts pull [--conversation <id>] [--after <pos>] --json
 * Prints one JSON object with { me, items, next }.
 *
 * Positions are tracked per conversation, like a real IM. Default behaviour is
 * deterministic: the first pull of a conversation returns one batch, later
 * pulls return nothing. MOCK_IM_LIVE=1 simulates a queue that keeps
 * producing new messages (up to three batches per conversation).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const afterIndex = args.indexOf("--after");
const after = afterIndex >= 0 ? args[afterIndex + 1] : undefined;
const convIndex = args.indexOf("--conversation");
const conversation = convIndex >= 0 ? args[convIndex + 1] : "team-eng";
const live = process.env.MOCK_IM_LIVE === "1";

const stateFile = process.env.MOCK_IM_STATE ?? join(process.cwd(), ".workbench", "mock-im-state.json");
interface MockState { pos: Record<string, string>; n: Record<string, number> }
function readState(): MockState {
  try {
    if (!existsSync(stateFile)) return { pos: {}, n: {} };
    const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as Partial<MockState>;
    const pos = parsed.pos && typeof parsed.pos === "object" ? parsed.pos : {};
    const n = parsed.n && typeof parsed.n === "object" ? parsed.n : {};
    return { pos, n };
  } catch {
    return { pos: {}, n: {} };
  }
}
function writeState(state: MockState): void {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state), "utf8");
}

function batch(n: number, conv: string) {
  return {
    me: "codex",
    items: [
      { id: conv + "-m" + n + "a", conversation: conv, sender: { id: "slack:team:platform" }, mentions_me: true, text: "@codex please check the failing pipeline (batch " + n + ")", at: "2026-01-01T00:00:0" + n + "Z" },
      { id: conv + "-m" + n + "b", conversation: conv, sender: { id: "slack:user:alice" }, mentions_me: false, text: "unrelated chatter", at: "2026-01-01T00:00:1" + n + "Z" }
    ],
    next: conv + "-m" + n + "b"
  };
}

const state = readState();
const seen = state.pos[conversation];

if (!seen) {
  const first = batch(1, conversation);
  state.pos[conversation] = first.next;
  state.n[conversation] = 1;
  writeState(state);
  console.log(JSON.stringify(first));
} else if (live) {
  const n = (state.n[conversation] ?? 1) + 1;
  state.n[conversation] = n;
  if (n > 3) {
    writeState(state);
    console.log(JSON.stringify({ items: [], next: seen }));
  } else {
    const next = batch(n, conversation);
    state.pos[conversation] = next.next;
    writeState(state);
    console.log(JSON.stringify(next));
  }
} else {
  console.log(JSON.stringify({ items: [], next: seen }));
}
