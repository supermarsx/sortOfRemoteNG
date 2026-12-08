import type { WinrmSectionProps } from "./types";
import { CollapsibleSection } from "../../ui/CollapsibleSection";
import { KeyRound } from "lucide-react";
import { Select } from "../../ui/forms";
import { InfoTooltip } from "../../ui/InfoTooltip";

const CSS = {
  select: "sor-form-select text-sm",
} as const;

// The WinRM transport implements Basic over HTTPS only. The other methods
// stay listed so a connection saved with one still shows what it holds, but
// they cannot be picked until the transport supports them.
const UNAVAILABLE = " (not available yet)";
const AUTH_OPTIONS = [
  { value: "basic", label: "Basic (username:password)" },
  {
    value: "negotiate",
    label: "Negotiate (auto NTLM / Kerberos)" + UNAVAILABLE,
    disabled: true,
  },
  { value: "ntlm", label: "NTLM" + UNAVAILABLE, disabled: true },
  { value: "kerberos", label: "Kerberos" + UNAVAILABLE, disabled: true },
  { value: "credssp", label: "CredSSP" + UNAVAILABLE, disabled: true },
];

const AuthSection: React.FC<WinrmSectionProps> = ({ ws, update }) => (
  <CollapsibleSection
    title="Authentication"
    icon={<KeyRound size={14} className="text-warning" />}
    defaultOpen
  >
    <div>
      <label className="block text-xs text-[var(--color-textSecondary)] mb-1">
        Authentication Method{" "}
        <InfoTooltip text="The authentication protocol used for WinRM connections. Only Basic over HTTPS is available at the moment." />
      </label>
      <Select
        value={ws.authMethod ?? "basic"}
        onChange={(v: string) =>
          update({ authMethod: v as WinrmSectionProps["ws"]["authMethod"] })
        }
        options={AUTH_OPTIONS}
        className={CSS.select}
      />
      {(ws.authMethod ?? "basic") === "basic" ? (
        <p className="text-xs text-[var(--color-textMuted)] mt-1.5">
          Sends credentials Base64-encoded over HTTPS. Requires Basic auth
          enabled on the target, and a local (not domain) account.
        </p>
      ) : (
        <p
          role="alert"
          data-testid="winrm-auth-unavailable"
          className="text-xs text-warning mt-1.5"
        >
          This method is not available yet, so the connection will fail. Switch
          to Basic.
        </p>
      )}
    </div>
  </CollapsibleSection>
);

export default AuthSection;
