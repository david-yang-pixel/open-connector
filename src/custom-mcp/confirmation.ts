import type { ActionOperationType } from "../core/types.ts";

import { optionalString } from "../core/cast.ts";
import { ProviderRequestError } from "../providers/provider-runtime.ts";

/** A mutating tool requires explicit caller intent in addition to the connection grant. */
export function requireMcpConfirmation(actionId: string, operationType: ActionOperationType, value: unknown): void {
  if (operationType !== "read" && optionalString(value) !== operationType) {
    throw new ProviderRequestError(
      400,
      `confirmOperation must be ${operationType} before invoking remote tool ${actionId}.`,
      { reason: "confirmation_required", actionId, operationType },
    );
  }
}
