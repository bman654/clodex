// Shared provider-shape predicates, so callers do not each re-derive them.

import type { RegistryProvider } from './types.js';

/**
 * The ChatGPT/Codex OAuth provider. Matched on auth type plus template rather than a
 * single id, because the record predating the rename still identifies as `openai`.
 */
export function isChatGptOAuthProvider(
  provider: Pick<RegistryProvider, 'id' | 'templateId' | 'authType'>,
): boolean {
  if (provider.authType !== 'oauth') return false;
  const template = provider.templateId ?? provider.id;
  return template === 'openai' || template === 'openai-oauth' || provider.id === 'openai-oauth';
}

/** The `chatgpt` provider: OpenAI's Sign in with ChatGPT for open-source apps. */
export const CHATGPT_SIWC_PROVIDER_ID = 'chatgpt';

/** Which ChatGPT-plan backend an OAuth route reaches. */
export type ChatGptBackend = 'codex' | 'siwc';

/** A Sign in with ChatGPT record. Separate from the Codex sign-in, never inferred from it. */
export function isChatGptSiwcProvider(
  provider: Pick<RegistryProvider, 'id' | 'templateId' | 'authType'>,
): boolean {
  if (provider.authType !== 'oauth') return false;
  return (provider.templateId ?? provider.id) === CHATGPT_SIWC_PROVIDER_ID
    || provider.id === CHATGPT_SIWC_PROVIDER_ID;
}

/**
 * The ChatGPT-plan backend a provider record signs in to, resolved once at the registry
 * boundary and carried onto every route, so nothing downstream re-derives it from the
 * provider id or the SDK package. Undefined for every non-ChatGPT provider.
 */
export function chatGptBackendOf(
  provider: Pick<RegistryProvider, 'id' | 'templateId' | 'authType'>,
): ChatGptBackend | undefined {
  if (isChatGptSiwcProvider(provider)) return 'siwc';
  if (isChatGptOAuthProvider(provider)) return 'codex';
  return undefined;
}

/** The `clodex providers auth …` command that signs in to this provider again. */
export function providerAuthCommand(providerId: string): string {
  const id = providerId === 'openai-oauth' ? 'openai' : providerId;
  return `clodex providers auth ${id}`;
}
