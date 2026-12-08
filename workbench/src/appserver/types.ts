/**
 * Wire contract for the codex app-server.
 *
 * The shapes below are the official ones: `npm run gen:types` regenerates
 * src/appserver/generated from the installed codex CLI, and the protocol types
 * below are imported from that generated source of truth. Do not hand-edit
 * copies of them here.
 */
import type { AskForApproval } from "./generated/v2/AskForApproval.ts";
import type { ApprovalsReviewer } from "./generated/v2/ApprovalsReviewer.ts";
import type { SandboxPolicy } from "./generated/v2/SandboxPolicy.ts";
import type { SandboxMode } from "./generated/v2/SandboxMode.ts";
import type { ThreadStartParams } from "./generated/v2/ThreadStartParams.ts";
import type { ThreadStartResponse } from "./generated/v2/ThreadStartResponse.ts";
import type { ThreadResumeParams } from "./generated/v2/ThreadResumeParams.ts";
import type { ThreadResumeResponse } from "./generated/v2/ThreadResumeResponse.ts";
import type { TurnStartParams } from "./generated/v2/TurnStartParams.ts";
import type { TurnStartResponse } from "./generated/v2/TurnStartResponse.ts";
import type { ReviewStartParams } from "./generated/v2/ReviewStartParams.ts";
import type { ReviewStartResponse } from "./generated/v2/ReviewStartResponse.ts";
import type { UserInput } from "./generated/v2/UserInput.ts";
import type { InitializeParams } from "./generated/InitializeParams.ts";
import type { InitializeResponse } from "./generated/InitializeResponse.ts";
import type { GetAccountResponse } from "./generated/v2/GetAccountResponse.ts";
import type { ModelListResponse } from "./generated/v2/ModelListResponse.ts";

export type {
  AskForApproval,
  ApprovalsReviewer,
  SandboxPolicy,
  SandboxMode,
  ThreadStartParams,
  ThreadStartResponse,
  ThreadResumeParams,
  ThreadResumeResponse,
  TurnStartParams,
  TurnStartResponse,
  ReviewStartParams,
  ReviewStartResponse,
  UserInput,
  InitializeParams,
  InitializeResponse,
  GetAccountResponse,
  ModelListResponse,
};

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** JSON-RPC "lite": request/response/notification shapes, no `jsonrpc` header on the wire. */
export interface RpcRequest { id: number | string; method: string; params?: Json }
export interface RpcResponse { id: number | string; result?: Json; error?: { code: number; message: string; data?: Json } }
export interface RpcNotification { method: string; params?: Json }

/** Approval decisions the app-server accepts back (both command and file change kinds). */
export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

export const NOTIFICATIONS = {
  turnStarted: "turn/started",
  turnCompleted: "turn/completed",
  turnDiffUpdated: "turn/diff/updated",
  itemStarted: "item/started",
  itemCompleted: "item/completed",
  agentMessageDelta: "item/agentMessage/delta",
  commandOutputDelta: "item/commandExecution/outputDelta",
  fileChangePatchUpdated: "item/fileChange/patchUpdated",
  threadStatusChanged: "thread/status/changed",
  error: "error",
  warning: "warning",
} as const;

export const SERVER_REQUESTS = {
  commandApproval: "item/commandExecution/requestApproval",
  fileChangeApproval: "item/fileChange/requestApproval",
} as const;
