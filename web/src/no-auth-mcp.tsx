import type { ActionDefinition, PolicyRules, ProviderDefinition } from "./model";
import type { ReactNode } from "react";

import { useTranslate } from "@embra/i18n/react";
import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import { evaluatePolicy } from "./policy";
import { Badge } from "./shared-ui";

export function noAuthMcpServices(providers: ProviderDefinition[]): ProviderDefinition[] {
  return providers.filter(
    (provider) => provider.customMcp && provider.authTypes.includes("no_auth") && provider.actions.length > 0,
  );
}

interface ToolChoice {
  action: ActionDefinition;
  checked: boolean;
  locked: boolean;
}

export function mcpToolChoices(provider: ProviderDefinition, rules: PolicyRules, unrestricted: boolean): ToolChoice[] {
  const layer = { source: "token" as const, rules };
  return provider.actions.map((action) => {
    const decision = evaluatePolicy(action.id, "action", [layer], action.operationType);
    const checked = decision.allowed && (rules.allowedActions.length > 0 || unrestricted);
    // Global grants and block rules also affect other selections. Edit them only in the advanced editor.
    const inherited =
      unrestricted ||
      rules.allowedActions.includes("*") ||
      rules.allowedActions.includes(`@operation:${action.operationType}`);
    return { action, checked, locked: inherited || decision.code === "action_blocked" };
  });
}

/** Editing a wildcard pins its remaining tools to the current catalog. Keep unrelated and stale rules intact. */
export function selectMcpTools(
  allowed: string[],
  provider: ProviderDefinition,
  choices: ToolChoice[],
  ids: string[],
  checked: boolean,
): string[] {
  const wildcard = `${provider.service}.*`;
  const targets = new Set(ids);
  if (!choices.some(({ action, locked }) => targets.has(action.id) && !locked)) return allowed;
  const next = new Set(allowed);
  if (next.delete(wildcard)) {
    for (const choice of choices) {
      if (choice.checked && !choice.locked) next.add(choice.action.id);
    }
  }
  for (const { action, locked } of choices) {
    if (!locked && targets.has(action.id)) {
      if (checked) next.add(action.id);
      else next.delete(action.id);
    }
  }
  return [...next];
}

interface NoAuthMcpEditorProps {
  services: ProviderDefinition[];
  rules: PolicyRules;
  unrestricted: boolean;
  onChange(allowedActions: string[]): void;
}

export function NoAuthMcpEditor(props: NoAuthMcpEditorProps): ReactNode {
  const t = useTranslate();
  if (props.services.length === 0) return null;
  return (
    <section className="token-permission-primary">
      <div className="token-permission-heading">
        <div>
          <h3>{t("access.policy.tools.noAuthMcp")}</h3>
          <p>{t("access.policy.tools.noAuthMcpHint")}</p>
        </div>
      </div>
      {props.services.map((provider) => (
        <McpServiceRow key={provider.service} {...props} provider={provider} />
      ))}
    </section>
  );
}

function McpServiceRow({
  provider,
  rules,
  unrestricted,
  onChange,
}: NoAuthMcpEditorProps & { provider: ProviderDefinition }): ReactNode {
  const t = useTranslate();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const choices = mcpToolChoices(provider, rules, unrestricted);
  const selected = choices.filter((choice) => choice.checked).length;
  const editable = choices.filter((choice) => !choice.locked);
  const allSelected = editable.length > 0 && editable.every((choice) => choice.checked);
  function setChecked(ids: string[], checked: boolean): void {
    onChange(selectMcpTools(rules.allowedActions, provider, choices, ids, checked));
  }
  return (
    <div className="min-w-0 rounded border bg-card/40">
      <div className="flex items-center gap-2 bg-muted/40 px-3">
        <input
          type="checkbox"
          className="size-5 shrink-0 cursor-pointer accent-primary disabled:cursor-default"
          aria-label={provider.displayName}
          checked={selected === choices.length}
          ref={(element) => {
            if (element) element.indeterminate = selected > 0 && selected < choices.length;
          }}
          disabled={editable.length === 0}
          onChange={() =>
            setChecked(
              editable.map(({ action }) => action.id),
              !allSelected,
            )
          }
        />
        <button
          type="button"
          className="flex min-h-11 min-w-0 flex-1 flex-wrap items-center gap-2 py-2 text-left text-sm"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded(!expanded)}
        >
          <strong className="min-w-0 flex-1 wrap-anywhere">{provider.displayName}</strong>
          <Badge>{t("access.policy.tools.selectionCount", { selected, total: choices.length })}</Badge>
          <ChevronDown size={16} className={expanded ? "rotate-180" : undefined} />
        </button>
      </div>
      {editable.length < choices.length ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">{t("access.policy.tools.noAuthMcpLocked")}</p>
      ) : null}
      {rules.allowedActions.includes(`${provider.service}.*`) ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">{t("access.policy.tools.noAuthMcpWildcard")}</p>
      ) : null}
      <div id={id} hidden={!expanded} className="max-h-72 divide-y overflow-y-auto">
        {expanded
          ? choices.map(({ action, checked, locked }) => (
              <label className="connection-tool-row" key={action.id}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={locked}
                  onChange={(event) => setChecked([action.id], event.target.checked)}
                />
                <span className="connection-tool-copy">
                  <code>{action.name}</code>
                  {action.description ? <small>{action.description}</small> : null}
                </span>
                <Badge tone={action.operationType === "destructive" ? "error" : undefined}>
                  {t(
                    action.operationType === "read"
                      ? "access.policy.tools.filterRead"
                      : action.operationType === "write"
                        ? "access.policy.tools.filterWrite"
                        : "access.policy.tools.filterDestructive",
                  )}
                </Badge>
              </label>
            ))
          : null}
      </div>
    </div>
  );
}
