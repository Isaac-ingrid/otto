// ADR-0034 Decisions 2 & 3: Workspace control-plane read/write handlers for `/app/api/recipes`.
import { normalizeRecipeId } from "@isaac2ingrid/protocol";
import { checkReplay, REQUEST_ID, saveReplay } from "./control-plane-replay.ts";
import type { Ledger } from "./ledger.ts";
import { SquadRecipeStoreError, type SquadRecipeRow } from "./recipes.ts";
import { WorkspaceError } from "./workspace.ts";

export interface RecipesControlPlaneDeps {
  ledger: Ledger;
  tx: <T>(fn: () => T) => T;
  audit: (event: string, detail: string) => void;
  onChanged?: () => void;
}

export function readRecipesControlPlane(ledger: Ledger): { recipes: SquadRecipeRow[] } {
  return {
    recipes: ledger.recipes.list({ includeBuiltIns: true }),
  };
}

export function mutateRecipesControlPlane(
  deps: RecipesControlPlaneDeps,
  body: Record<string, unknown>,
): unknown {
  const { id, action } = body;
  if (typeof id !== "string" || !REQUEST_ID.test(id) || typeof action !== "string") {
    throw new WorkspaceError("bad_request", 400);
  }
  const { id: _ignored, ...rest } = body;
  const key = `recipe:${id}`;
  const reqSig = JSON.stringify(rest);
  const replayed = checkReplay<unknown>(deps.ledger, key, reqSig);
  if (replayed !== null) return replayed;

  let result: unknown;
  try {
    result = deps.tx(() => {
      let out: unknown;
      switch (action) {
        case "upsert": {
          const candidate =
            typeof body.recipe === "object" && body.recipe !== null
              ? (body.recipe as Record<string, unknown>)
              : (() => {
                  const { action: _ignoredAction, ...flatFields } = rest;
                  return flatFields;
                })();
          const saved = deps.ledger.recipes.upsert(candidate);
          out = { ok: true, id, recipe: saved };
          break;
        }
        case "toggle_enabled":
        case "toggle": {
          const { recipeId, enabled } = body;
          const normId = typeof recipeId === "string" ? normalizeRecipeId(recipeId) : undefined;
          if (!normId || typeof enabled !== "boolean") {
            throw new WorkspaceError("bad_request", 400);
          }
          const saved = deps.ledger.recipes.setEnabled(normId, enabled);
          out = { ok: true, id, recipe: saved };
          break;
        }
        case "delete":
        case "remove": {
          const { recipeId } = body;
          const normId = typeof recipeId === "string" ? normalizeRecipeId(recipeId) : undefined;
          if (!normId) {
            throw new WorkspaceError("bad_request", 400);
          }
          const removed = deps.ledger.recipes.remove(normId);
          if (!removed) throw new WorkspaceError("not_found", 404);
          out = { ok: true, id, recipeId: normId };
          break;
        }
        default:
          throw new WorkspaceError("bad_request", 400);
      }
      saveReplay(deps.ledger, key, reqSig, out);
      return out;
    });
  } catch (err) {
    if (err instanceof SquadRecipeStoreError) {
      if (err.code === "builtin_immutable") {
        throw new WorkspaceError("builtin_immutable", 409, {
          message: "Built-in squad recipes are immutable.",
        });
      }
      if (err.code === "recipe_in_use") {
        throw new WorkspaceError("recipe_in_use", 409, {
          message: "Cannot delete a squad recipe referenced by an active or gated worker.",
        });
      }
      if (err.code === "recipe_not_found") {
        throw new WorkspaceError("not_found", 404);
      }
      throw new WorkspaceError("invalid_recipe", 400, {
        message: err.issues?.join("; ") ?? "invalid recipe",
      });
    }
    throw err;
  }

  deps.audit("web_recipe_mutated", action);
  deps.onChanged?.();
  return result;
}
