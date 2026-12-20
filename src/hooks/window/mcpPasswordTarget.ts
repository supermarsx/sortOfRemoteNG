import type { CredentialTypingTarget } from "../../utils/security/credentialTyping";
type Target = {
  databaseId: string;
  connectionId: string;
  origin: string;
  type: (
    resolve: (target: CredentialTypingTarget) => Promise<void>,
  ) => Promise<void>;
};
const targets = new Map<string, Target>();
export function registerMcpPasswordTarget(id: string, target: Target) {
  targets.set(id, target);
  return () => {
    if (targets.get(id) === target) targets.delete(id);
  };
}
export function getMcpPasswordTarget(id: string) {
  return targets.get(id);
}
