import { friendlyMcpName } from "../../../types/mcp/mcpServer";
import {
  catalogPolicyChange,
  PermissionPresets,
  PermissionPicker,
} from "./PermissionControls";
import React from "react";
import { useTranslation } from "react-i18next";
import { MessageSquare, ListChecks, CheckCircle, Circle } from "lucide-react";
import { mcpToolPolicy } from "../../../types/mcp/mcpServer";
import type { McpTabProps } from "./types";

export const PromptsTab: React.FC<McpTabProps> = ({ mgr }) => {
  const { t } = useTranslation();
  const change = catalogPolicyChange({ mgr }, true);
  const { enabled_prompts, use_prompt_allowlist } = mgr.config;
  const isExposed = (name: string) =>
    !mgr.config.denied_prompts?.includes(name) &&
    ((!use_prompt_allowlist && enabled_prompts.length === 0) ||
      enabled_prompts.includes(name));
  const exposedCount = mgr.prompts.filter(({ name }) => isExposed(name)).length;

  return (
    <div className="space-y-3" data-testid="mcp-prompts-tab">
      <div className="text-xs text-[var(--color-textSecondary)]">
        {t(
          "mcpServer.prompts.exposedCount",
          "{{exposed}} of {{total}} prompts exposed to clients",
          {
            exposed: exposedCount,
            total: mgr.prompts.length,
          },
        )}
      </div>

      <PermissionPresets title="Prompts" items={mgr.prompts} change={change} />
      {mgr.prompts.map((prompt) => (
        <div
          key={prompt.name}
          className="p-3 rounded-lg bg-[var(--color-surfaceHover)] border border-[var(--color-border)]"
          data-testid={`mcp-prompt-${prompt.name}`}
        >
          <div className="flex items-center gap-2 mb-1">
            <MessageSquare size={12} className="text-primary" />
            <span className="text-xs font-mono font-medium text-[var(--color-text)]">
              {friendlyMcpName(prompt.name)}
              <span className="block text-xs text-[var(--color-textMuted)]">
                {prompt.name}
              </span>
            </span>
            <span className="ml-auto text-[10px] text-[var(--color-textSecondary)]">
              {isExposed(prompt.name)
                ? mcpToolPolicy(mgr.config, prompt.name, true).mode === "ask" &&
                  !mgr.config.skip_permission_prompts
                  ? "Ask in desktop"
                  : t("mcpServer.tools.exposed", "Exposed")
                : t("mcpServer.tools.disabled", "Disabled")}
            </span>
          </div>
          <PermissionPicker
            name={prompt.name}
            policy={mcpToolPolicy(mgr.config, prompt.name, true)}
            change={change}
          />
          {prompt.description && (
            <p className="text-[10px] text-[var(--color-textSecondary)] mb-2">
              {prompt.description}
            </p>
          )}
          {prompt.arguments && prompt.arguments.length > 0 && (
            <div className="space-y-1">
              <div className="flex items-center gap-1 text-[9px] font-semibold uppercase text-[var(--color-textSecondary)]">
                <ListChecks size={9} />
                {t("mcpServer.prompts.arguments", "Arguments")}
              </div>
              {prompt.arguments.map((arg) => (
                <div
                  key={arg.name}
                  className="flex items-center gap-2 pl-2 text-[10px]"
                >
                  {arg.required ? (
                    <CheckCircle size={9} className="text-success" />
                  ) : (
                    <Circle
                      size={9}
                      className="text-[var(--color-textSecondary)]"
                    />
                  )}
                  <span className="font-mono text-[var(--color-text)]">
                    {arg.name}
                  </span>
                  {arg.required && (
                    <span className="text-[8px] px-1 py-0.5 rounded bg-success/20 text-success">
                      {t("mcpServer.prompts.required", "required")}
                    </span>
                  )}
                  {arg.description && (
                    <span className="text-[var(--color-textSecondary)]">
                      — {arg.description}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      ))}

      {mgr.prompts.length === 0 && (
        <div className="text-center py-8 text-xs text-[var(--color-textSecondary)]">
          {t("mcpServer.prompts.empty", "No prompts available")}
        </div>
      )}
    </div>
  );
};
