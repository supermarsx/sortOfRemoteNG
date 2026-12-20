import { Select } from "../../ui/forms";
import { changeMcpPolicy, mcpToolPolicy } from "../../../types/mcp/mcpServer";
import type { McpTabProps } from "./types";

type Change = (names: string[], mode: string) => void;

export function catalogPolicyChange(
  { mgr }: McpTabProps,
  prompt = false,
): Change {
  return (names, mode) =>
    void mgr.updateConfig(changeMcpPolicy(mgr.config, names, mode, prompt));
}

export function PermissionPresets({
  title,
  items,
  change,
}: {
  title: string;
  items: { name: string }[];
  change: Change;
}) {
  if (!items.length) return null;
  return (
    <div
      className="flex flex-wrap items-center gap-2"
      role="group"
      aria-label={title + " permission presets"}
    >
      {Object.entries({
        allow: "Allow all",
        ask: "Prompt all",
        deny: "Dismiss all",
      }).map(([mode, label]) => (
        <button
          key={mode}
          type="button"
          className="sor-btn sor-btn-secondary"
          onClick={() =>
            change(
              items.map((item) => item.name),
              mode,
            )
          }
        >
          {label}
        </button>
      ))}
      <span className="text-[10px] text-[var(--color-textMuted)]">
        Applies to all {items.length} {title.toLowerCase()}. Disabled items stay
        disabled.
      </span>
    </div>
  );
}

export function PermissionPicker({
  name,
  policy,
  change,
}: {
  name: string;
  policy: ReturnType<typeof mcpToolPolicy>;
  change: Change;
}) {
  return (
    <div className="shrink-0">
      <Select
        label={`Approval for ${name}`}
        variant="form-sm"
        className="shrink-0"
        value={policy.mode}
        options={policy.options}
        onChange={(value) => change([name], value)}
      />
      {policy.overridden && (
        <div className="text-xs text-orange-400">Allowed by skip mode</div>
      )}
    </div>
  );
}
