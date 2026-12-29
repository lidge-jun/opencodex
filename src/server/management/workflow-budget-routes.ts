import { jsonResponse } from "../auth-cors";
import type { OcxConfig } from "../../types";
import type { ManagementContext } from "./context";
import { readManagementJsonBodyOr } from "./body";
import { captureConfigTopLevelRollback, deleteConfigTopLevelKey } from "../../config/rebase-provenance";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import {
  WORKFLOW_BUDGET_BOUNDS,
  WORKFLOW_BUDGET_SHAPE_HINT,
  workflowBudgetSchema,
} from "../../config/schema/workflow-budget";
import { resolveWorkflowBudgetPolicy } from "../../lib/workflow-budget-config";
import {
  clearWorkflowBudgetForRoot,
  DEFAULT_WORKFLOW_BUDGET_POLICY,
  listTrackedWorkflowRoots,
  listWorkflowBudgetEvents,
  workflowBudgetSnapshot,
  WORKFLOW_EVENT_CAPACITY,
} from "../../lib/workflow-budget";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = WORKFLOW_EVENT_CAPACITY;
const MAX_ROOT_ID_LENGTH = 200;
const INVALID_BODY = Symbol("invalid-body");

/** Effective ceilings plus what the dashboard needs to draw them: defaults, bounds, the fixed window. */
function workflowBudgetSettings(config: OcxConfig) {
  const policy = resolveWorkflowBudgetPolicy(config);
  return {
    maxConcurrentChildren: policy.maxConcurrentChildren,
    maxPhysicalSends: policy.maxPhysicalSends,
    maxDistinctChildren: policy.maxDistinctChildren,
    interactiveReserve: policy.interactiveReserve,
    windowMs: DEFAULT_WORKFLOW_BUDGET_POLICY.windowMs,
    defaults: {
      maxConcurrentChildren: DEFAULT_WORKFLOW_BUDGET_POLICY.maxConcurrentChildren,
      maxPhysicalSends: DEFAULT_WORKFLOW_BUDGET_POLICY.maxPhysicalSends,
      maxDistinctChildren: DEFAULT_WORKFLOW_BUDGET_POLICY.maxDistinctChildren,
    },
    bounds: WORKFLOW_BUDGET_BOUNDS,
  };
}

/** Partial PUTs preserve omitted ceilings; JSON null removes the block and restores the defaults. */
async function putWorkflowBudgetSettings(ctx: ManagementContext): Promise<Response> {
  const { req, config } = ctx;
  const body = await readManagementJsonBodyOr(req, INVALID_BODY);
  const parsed = body === null ? null : workflowBudgetSchema.safeParse(body);
  if (parsed !== null && !parsed.success) {
    return jsonResponse(
      { error: { code: "invalid_workflow_budget", message: "body must be null or an object that " + WORKFLOW_BUDGET_SHAPE_HINT } },
      400,
      req,
      config,
    );
  }
  const persist = ctx.deps.saveConfigPreservingClaudeCode
    ?? (await import("../../config")).saveConfigPreservingClaudeCode;
  const restore = captureConfigTopLevelRollback(config, ["workflowBudget"]);
  try {
    if (parsed === null) deleteConfigTopLevelKey(config, "workflowBudget");
    else config.workflowBudget = { ...config.workflowBudget, ...parsed.data };
    persist(config);
  } catch (error) {
    // Published bytes remain authoritative even if later bookkeeping failed.
    if (!(error instanceof ConfigWritePublishedError)) restore();
    throw error;
  }
  return jsonResponse(workflowBudgetSettings(config), 200, req, config);
}

function parseRootId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ROOT_ID_LENGTH) return null;
  return trimmed;
}

function invalidRootResponse(req: Request, config: OcxConfig): Response {
  return jsonResponse(
    { error: { code: "invalid_root", message: "root must be a non-empty string of at most 200 characters" } },
    400,
    req,
    config,
  );
}

function parseLimitParam(rawLimit: string | null): { ok: true; limit: number } | { ok: false } {
  if (rawLimit !== null && !/^\d+$/.test(rawLimit)) return { ok: false };
  return {
    ok: true,
    limit: rawLimit === null ? DEFAULT_LIMIT : Math.min(MAX_LIMIT, Number.parseInt(rawLimit, 10)),
  };
}

export async function handleWorkflowBudgetRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { url, req, config } = ctx;

  if (url.pathname === "/api/workflow-budget/settings" && req.method === "GET") {
    return jsonResponse(workflowBudgetSettings(config), 200, req, config);
  }
  if (url.pathname === "/api/workflow-budget/settings" && req.method === "PUT") return putWorkflowBudgetSettings(ctx);
  const policy = resolveWorkflowBudgetPolicy(config);

  if (url.pathname === "/api/workflow-budget") {
    if (req.method !== "GET") return null;

    const parsedLimit = parseLimitParam(url.searchParams.get("limit"));
    if (!parsedLimit.ok) {
      return jsonResponse(
        { error: { code: "invalid_limit", message: "limit must be a non-negative integer" } },
        400,
        req,
        config,
      );
    }
    const { limit } = parsedLimit;

    const rawRoot = url.searchParams.get("root");
    if (rawRoot !== null) {
      const rootId = parseRootId(rawRoot);
      if (rootId === null) return invalidRootResponse(req, config);
      const snapshot = workflowBudgetSnapshot(rootId, policy);
      // An unknown id is a 200 with `root: null`, not a 404: the operator asked what this
      // process currently holds for that token, and "nothing" is a legitimate answer. POST
      // /clear is the opposite — claiming to forgive a ceiling that was never tracked would
      // report a success that did not happen.
      return jsonResponse(
        {
          root: snapshot ? { rootId, ...snapshot } : null,
          events: listWorkflowBudgetEvents(WORKFLOW_EVENT_CAPACITY)
            .filter((event) => event.rootId === rootId)
            .slice(0, limit),
        },
        200,
        req,
        config,
      );
    }

    return jsonResponse(
      {
        roots: listTrackedWorkflowRoots(limit, policy),
        events: listWorkflowBudgetEvents(limit),
      },
      200,
      req,
      config,
    );
  }

  if (url.pathname === "/api/workflow-budget/clear") {
    if (req.method !== "POST") return null;

    const body = await readManagementJsonBodyOr(req, {});
    const rawRoot = body && typeof body === "object" && !Array.isArray(body)
      ? (body as { root?: unknown }).root
      : undefined;
    const rootId = parseRootId(rawRoot);
    if (rootId === null) return invalidRootResponse(req, config);

    const before = clearWorkflowBudgetForRoot(rootId, policy);
    if (!before) {
      return jsonResponse(
        { error: { code: "unknown_root", message: "root is not currently tracked" } },
        404,
        req,
        config,
      );
    }
    return jsonResponse({ cleared: true, root: rootId, before }, 200, req, config);
  }

  return null;
}
