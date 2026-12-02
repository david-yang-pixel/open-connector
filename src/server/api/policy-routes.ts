import type { ActionPolicySnapshot } from "../../core/action-policy.ts";
import type { RuntimeLogger } from "../../core/types.ts";
import type { IRuntimePolicyStore } from "../storage/runtime-policy-store.ts";
import type { RuntimeTokenService } from "../storage/runtime-token-service.ts";
import type { Context } from "hono";

import { Hono } from "hono";
import { optionalString } from "../../core/cast.ts";
import { summarizeRuntimeToken } from "../storage/runtime-token-service.ts";
import { jsonError, readJsonBody } from "./http-utils.ts";
import { policyRequestMaxBytes, readRuntimePolicyRules, readTokenPolicy } from "./policy-input.ts";

export interface PolicyRoutesOptions {
  runtimeTokens: RuntimeTokenService;
  runtimePolicyStore: IRuntimePolicyStore;
  deploymentPolicyRules: unknown;
  getPolicySnapshot: (context: Context) => Promise<ActionPolicySnapshot>;
  /** Without an admin token every network peer of the console is an administrator. */
  adminAuthConfigured: boolean;
  logger?: RuntimeLogger;
}

/** Runtime token management and runtime policy administration routes. */
export function createPolicyRoutes({
  runtimeTokens,
  runtimePolicyStore,
  deploymentPolicyRules,
  getPolicySnapshot,
  adminAuthConfigured,
  logger,
}: PolicyRoutesOptions): Hono {
  const app = new Hono();

  app.get("/runtime-tokens", async (context) => context.json(await runtimeTokens.listTokens()));

  // Reveal one saved runtime token only behind the admin token; without one the endpoint stays closed.
  app.get("/runtime-tokens/:id/secret", async (context) => {
    if (!adminAuthConfigured) {
      return jsonError(
        context,
        403,
        "admin_auth_required",
        "Set OOMOL_CONNECT_ADMIN_TOKEN before revealing saved runtime tokens.",
      );
    }
    const id = context.req.param("id");
    context.header("cache-control", "no-store");
    const revealed = await runtimeTokens.revealToken(id);
    if (revealed.status === "not_found") {
      return jsonError(context, 404, "runtime_token_not_found", `Runtime token not found: ${id}.`);
    }
    if (revealed.status === "not_stored") {
      return jsonError(
        context,
        400,
        "runtime_token_not_stored",
        "Only a hash was stored for this runtime token, so its value cannot be revealed.",
      );
    }
    logger?.info({ tokenId: revealed.id }, "runtime token revealed");
    return context.json({ id: revealed.id, token: revealed.token });
  });

  app.post("/runtime-tokens", async (context) => {
    const body = await readJsonBody(context, policyRequestMaxBytes);
    const name = optionalString(body.name);
    if (!name) {
      return jsonError(context, 400, "invalid_input", "name is required.");
    }

    const created = await runtimeTokens.createToken(name, readTokenPolicy(body, true), {
      storeToken: adminAuthConfigured,
    });
    context.header("cache-control", "no-store");
    return context.json({
      token: created.token,
      record: summarizeRuntimeToken(created.record),
    });
  });

  app.put("/runtime-tokens/:id", async (context) => {
    const id = context.req.param("id");
    const body = await readJsonBody(context, policyRequestMaxBytes);
    const token = await runtimeTokens.updateTokenPolicy(id, readTokenPolicy(body));
    return token
      ? context.json(token)
      : jsonError(context, 404, "runtime_token_not_found", `Runtime token not found: ${id}.`);
  });

  app.delete("/runtime-tokens/:id", async (context) => {
    const id = context.req.param("id");
    if (!(await runtimeTokens.revokeToken(id))) {
      return jsonError(context, 404, "runtime_token_not_found", `Runtime token not found: ${id}.`);
    }

    return context.json({ id, revoked: true });
  });

  app.get("/runtime-policy", async (context) => context.json((await getPolicySnapshot(context)).state));

  app.put("/runtime-policy", async (context) => {
    const body = await readJsonBody(context, policyRequestMaxBytes);
    const rules = readRuntimePolicyRules(body);
    const updatedAt = new Date().toISOString();
    await runtimePolicyStore.set({ rules, updatedAt });
    return context.json({
      deployment: deploymentPolicyRules,
      runtime: rules,
      updatedAt,
    });
  });

  return app;
}
