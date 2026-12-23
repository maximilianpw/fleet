import type { AuthFileItem } from '@/types';
import type { BuiltInOAuthProvider } from '@/services/api';
import { resolveAuthProvider } from '@/utils/quota/validators';
import { isRuntimeOnlyAuthFile } from './constants';

const LOGIN_BY_CREDENTIAL = new Map<string, BuiltInOAuthProvider>([
  ['antigravity', 'antigravity'],
  ['claude', 'anthropic'],
  ['codex', 'codex'],
  ['devin', 'devin'],
  ['kimi', 'kimi'],
  ['kimi-ai', 'kimi-ai'],
  ['meta', 'meta'],
  ['xai', 'xai'],
]);

export const credentialProvider = (file: AuthFileItem): string => {
  const raw = String(file.provider ?? file.type ?? '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
  return raw === 'kimi-ai' ? raw : resolveAuthProvider(file);
};

/** The built-in login that can replace this credential, or null when there is none. */
export const loginProviderFor = (file: AuthFileItem): BuiltInOAuthProvider | null => {
  const accountType = String(file.account_type ?? '')
    .trim()
    .toLowerCase();
  if (accountType === 'api_key' || isRuntimeOnlyAuthFile(file)) return null;
  return LOGIN_BY_CREDENTIAL.get(credentialProvider(file)) ?? null;
};
