// provider-auth.ts — clodex providers auth: Sign in with ChatGPT (`chatgpt`, browser) and the
// deprecated Codex-client sign-in (`openai`, device code or browser)

import { printOAuthBrowserPanel, printOAuthStepsPanel } from '../ui.js';
import pc from 'picocolors';
import * as p from '@clack/prompts';
import open from 'open';
import {
  probeProviderCredentialStore,
  provisionProviderCredential,
  readStoredProviderOAuthCredential,
  resolveProviderCredentialWithSource,
  saveProviderCredential,
} from '../env.js';
import { OAUTH_ACCOUNT_ENV } from '../oauth-account-selection.js';
import { credentialInstanceAuthRef } from '../credential-helper.js';
import { runOpenAiBrowserFlow, runOpenAiDeviceCodeFlow } from '../oauth/openai.js';
import {
  revokeSiwcRefreshToken,
  runSiwcBrowserFlow,
  SIWC_CLIENT_ID_KEY,
  siwcClientIdFromCredential,
  siwcRemoteSignInHint,
} from '../oauth/chatgpt-siwc.js';
import {
  supportsNativeOAuth,
  tokensToStoredCredential,
  oauthCredentialToKeychainJson,
  type NativeOAuthProviderId,
  type StoredOAuthCredential,
} from '../oauth/types.js';
import { getTemplateById } from '../provider-templates.js';
import { oauthAuthRef, toOAuthRegistryId } from './import-build.js';
import {
  cancelCredentialDelete,
  journalCredentialWrite,
  queueCredentialDelete,
  reconcilePendingCredentialDeletes,
} from './credential-lifecycle.js';
import { loadRegistryStrict, saveRegistry } from './io.js';
import {
  withCredentialMutationLock,
  withProviderMutationLock,
  withRegistryWriteLock,
} from './lock.js';
import { refreshProviderModelsWithCredential } from './refresh-models.js';
import { OAUTH_ACCOUNT_NAME_RE, type RegistryProvider } from './types.js';
import { CHATGPT_SIWC_PROVIDER_ID, providerAuthCommand } from './provider-kind.js';

export { providerAuthCommand } from './provider-kind.js';
import {
  getOAuthAccountSlot,
  providerDefaultAuthRef,
  storeActiveOAuthAccount,
} from './oauth-account-storage.js';

export type { StoredOAuthCredential } from '../oauth/types.js';

export type ProviderAuthMethod = 'native' | 'browser';

export interface ProviderAuthOptions {
  method?: ProviderAuthMethod;
  /**
   * Sign in with ChatGPT only: register the slot anew instead of re-authorizing the app
   * registration its current sign-in holds — the repair when re-authorizing keeps failing,
   * for example because the sign-in is for another ChatGPT account.
   */
  newRegistration?: boolean;
  /** Named account slot; stores a disjoint credential without touching the default. */
  account?: string;
}

/** Validate a named-account slot; the name lands in credential-store scopes and env values. */
export function validateOAuthAccountName(name: string): string {
  const trimmed = name.trim().toLowerCase();
  if (!OAUTH_ACCOUNT_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid account name "${name}" — use 1-32 characters: lowercase letters, digits, "-" or "_", starting with a letter or digit.`,
    );
  }
  return trimmed;
}

export interface ProviderAuthResult {
  providerId: string;
  credential: StoredOAuthCredential;
  registryProvider: RegistryProvider;
  credentialCleanupPending: boolean;
}

const OPENAI_DISPLAY = 'OpenAI ChatGPT Plus/Pro';
const PROVIDER_DISPLAY: Record<NativeOAuthProviderId, string> = {
  openai: OPENAI_DISPLAY,
  'openai-oauth': OPENAI_DISPLAY,
  chatgpt: 'ChatGPT',
};


/** One line steering Codex sign-in users to the supported flow. */
export const CODEX_SIGN_IN_DEPRECATION_NOTE =
  'The Codex sign-in (clodex providers auth openai) is deprecated. '
  + 'Use Sign in with ChatGPT instead: clodex providers auth chatgpt';

function openBrowser(url: string): void {
  open(url).catch(() => {});
}

async function runNativeDeviceCode(providerId: NativeOAuthProviderId): Promise<StoredOAuthCredential> {
  const label = PROVIDER_DISPLAY[providerId];
  printOAuthStepsPanel(`${label} — Sign in`, label);

  const spinner = p.spinner();
  spinner.start('Waiting for authorization...');

  try {
    const { tokens, accountId } = await runOpenAiDeviceCodeFlow(({ url, userCode }) => {
      spinner.stop('');
      p.log.info(`Visit: ${pc.cyan(url)}`);
      p.log.info(`Enter code: ${pc.bold(userCode)}`);
      openBrowser(url);
      spinner.start('Waiting for authorization...');
    });
    spinner.stop(pc.green('Signed in to OpenAI ChatGPT'));
    return tokensToStoredCredential(tokens, undefined, accountId);
  } catch (err) {
    spinner.stop('');
    throw err;
  }
}

/**
 * Sign in with ChatGPT. A slot that already holds a sign-in re-authorizes the client its
 * sign-in registered (so ChatGPT shows one connection per slot, not one per sign-in);
 * an empty slot registers a new one.
 */
async function runChatGptSiwcSignIn(
  savedClientId: string | undefined,
  account: string | undefined,
  heldClientId?: string,
): Promise<StoredOAuthCredential> {
  const label = PROVIDER_DISPLAY.chatgpt;
  // The user approves clodex — the app asking — not ChatGPT.
  printOAuthBrowserPanel(`${label} — Sign in with ChatGPT`, label, 'Approve clodex in ChatGPT');

  const spinner = p.spinner();
  spinner.start('Opening your browser...');

  try {
    const { tokens, clientId } = await runSiwcBrowserFlow(({ url }) => {
      spinner.stop('');
      p.log.info(`If the browser did not open, visit: ${pc.cyan(url)}`);
      p.log.info(pc.dim(siwcRemoteSignInHint(callbackPortOf(url))));
      openBrowser(url);
      spinner.start('Waiting for sign-in in your browser...');
    }, { savedClientId, account, ...(heldClientId ? { heldClientId } : {}) });
    spinner.stop(pc.green('Signed in with ChatGPT'));
    // No accountId: these tokens carry no ChatGPT account id and send no account header.
    return tokensToStoredCredential(tokens, undefined, undefined, { [SIWC_CLIENT_ID_KEY]: clientId });
  } catch (err) {
    spinner.stop('');
    throw err;
  }
}

/** The loopback port an authorize URL's redirect_uri names (1455 unless it was busy). */
function callbackPortOf(authorizeUrl: string): string | undefined {
  try {
    const redirect = new URL(authorizeUrl).searchParams.get('redirect_uri');
    return redirect ? new URL(redirect).port || undefined : undefined;
  } catch {
    return undefined;
  }
}

/** The sign-in a slot holds now, as what revoking it needs, if it holds a usable one. */
async function currentSiwcSignIn(
  authRef: string | undefined,
): Promise<{ refreshToken: string; clientId: string } | undefined> {
  if (!authRef) return undefined;
  try {
    const stored = await readStoredProviderOAuthCredential(authRef);
    const clientId = stored ? siwcClientIdFromCredential(stored) : undefined;
    return stored?.refresh && clientId ? { refreshToken: stored.refresh, clientId } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * After `--new-registration` saved its sign-in: the sign-in that save displaced (captured
 * under the same lock) is still a live grant at OpenAI, so sign it out (best effort) and say
 * where its entry stays listed.
 * Only when the registration really changed — revoking a token of the client just signed
 * in may end that client's whole grant (see crud.ts).
 */
async function retireReplacedSiwcRegistration(
  replaced: { refreshToken: string; clientId: string } | undefined,
  cred: StoredOAuthCredential,
): Promise<void> {
  if (!replaced || replaced.clientId === siwcClientIdFromCredential(cred)) return;
  await revokeSiwcRefreshToken(replaced.refreshToken, replaced.clientId).catch(() => false);
  p.log.info('The earlier clodex entry stays listed in ChatGPT\'s settings; you can disable it there.');
}

/** The issued client id of the sign-in a slot holds now, if it holds a usable one. */
async function savedSiwcClientId(authRef: string | undefined): Promise<string | undefined> {
  if (!authRef) return undefined;
  try {
    const stored = await readStoredProviderOAuthCredential(authRef);
    return stored ? siwcClientIdFromCredential(stored) : undefined;
  } catch {
    // Unreadable: register anew rather than fail the sign-in that would repair it.
    return undefined;
  }
}

async function runNativeBrowserSignIn(providerId: NativeOAuthProviderId): Promise<StoredOAuthCredential> {
  const label = PROVIDER_DISPLAY[providerId];
  printOAuthBrowserPanel(`${label} — Sign in`, label);

  const spinner = p.spinner();
  spinner.start('Opening your browser...');

  try {
    const { tokens, accountId } = await runOpenAiBrowserFlow(({ url }) => {
      spinner.stop('');
      p.log.info(`If the browser did not open, visit: ${pc.cyan(url)}`);
      openBrowser(url);
      spinner.start('Waiting for sign-in in your browser...');
    });
    spinner.stop(pc.green('Signed in to OpenAI ChatGPT'));
    return tokensToStoredCredential(tokens, undefined, accountId);
  } catch (err) {
    spinner.stop('');
    throw err;
  }
}

async function upsertOAuthAccountSlot(
  registryId: string,
  account: string,
  authRef: string,
  expectedAuthRef: string | undefined,
): Promise<RegistryProvider> {
  return withRegistryWriteLock(async () => {
    const registry = loadRegistryStrict();
    const entry = registry.providers.find(pr => pr.id === registryId);
    if (!entry) {
      throw new Error(
        `Provider "${registryId}" is not configured yet — run the default sign-in first: ${providerAuthCommand(registryId)}`,
      );
    }
    const previousAuthRef = getOAuthAccountSlot(entry, account)?.authRef;
    if (previousAuthRef !== expectedAuthRef) {
      throw new Error(`Account "${account}" of "${registryId}" changed while its credential was being saved`);
    }
    const updated: RegistryProvider = {
      ...entry,
      authAccounts: {
        ...entry.authAccounts,
        [account]: {
          authRef,
          addedAt: new Date().toISOString(),
        },
      },
    };
    if (entry.activeAuthAccount === account) {
      // The selected slot is also the downgrade-visible top-level reference.
      // This additionally repairs a legacy broken selector when reauth creates
      // its missing slot: the old top-level ref is still the proven default.
      storeActiveOAuthAccount(updated, account, authRef);
      delete updated.modelsCache;
      delete updated.refreshedAt;
    }
    const idx = registry.providers.findIndex(provider => provider.id === registryId);
    registry.providers[idx] = updated;
    if (previousAuthRef && previousAuthRef !== authRef) {
      await queueCredentialDelete(previousAuthRef);
    }
    saveRegistry(registry);
    try {
      await cancelCredentialDelete(authRef);
    } catch {
      // Reconciliation below reports and retries the committed marker.
    }
    return updated;
  });
}

export async function saveNativeOAuthCredential(
  providerId: string,
  tokens: import('../oauth/types.js').OAuthTokenResponse,
  accountId?: string,
  providerData?: Record<string, unknown>,
): Promise<void> {
  const cred = tokensToStoredCredential(tokens, undefined, accountId, providerData);
  await persistNativeOAuthCredential(providerId, cred);
}

/**
 * The OAuth provider shares a templateId with the API-key provider (openai),
 * so it needs a distinguishing display name for pickers.
 */
function oauthDisplayName(registryId: string, fallbackName: string): string {
  if (registryId === 'openai-oauth') return 'OpenAI (ChatGPT)';
  if (registryId === CHATGPT_SIWC_PROVIDER_ID) return 'ChatGPT';
  return fallbackName;
}

async function upsertOAuthProvider(
  providerId: string,
  authRef: string,
  expectedAuthRef: string | undefined,
): Promise<RegistryProvider> {
  return withRegistryWriteLock(async () => {
    const registryId = toOAuthRegistryId(providerId);
    const templateId = providerId.replace(/-oauth$/, '') || providerId;
    const registry = loadRegistryStrict();
    const template = getTemplateById(templateId);
    let entry: RegistryProvider | undefined = registry.providers.find(pr => pr.id === registryId);
    if ((entry ? providerDefaultAuthRef(entry) : undefined) !== expectedAuthRef) {
      throw new Error(`Provider "${registryId}" changed while its credential was being saved`);
    }

    if (!entry) {
      if (!template) {
        throw new Error(`Provider "${providerId}" is not in your registry and has no template`);
      }
    }

    const previousAuthRef = entry ? providerDefaultAuthRef(entry) : undefined;
    if (!entry) {
      if (!template) throw new Error(`Provider "${providerId}" has no template`);
      const displayName = oauthDisplayName(registryId, template.name);
      entry = {
        id: registryId,
        templateId,
        name: displayName,
        enabled: true,
        authRef,
        authType: 'oauth',
        api: {
          npm: template.npm,
          url: template.defaultBaseUrl ?? '',
          ...(template.headers ? { headers: template.headers } : {}),
        },
        addedAt: new Date().toISOString(),
      };
    } else if (entry.activeAuthAccount) {
      const selected = getOAuthAccountSlot(entry, entry.activeAuthAccount);
      if (!selected) {
        throw new Error(
          `Provider "${registryId}" is set to use account "${entry.activeAuthAccount}", which no longer exists`,
        );
      }
      // Reauthenticating the inactive provider default must not replace the
      // selected slot published in authRef or invalidate its entitlement cache.
      entry = {
        ...entry,
        authType: 'oauth',
        authRef: selected.authRef,
        defaultAuthRef: authRef,
        templateId,
      };
      // The parked catalog belonged to the replaced default credential.
      delete entry.defaultModelsCache;
      // A dormant non-OAuth selector may carry a top-level catalog owned by
      // its prior API credential. Once OAuth is restored, the top-level cache
      // must describe the selected slot for both current and downgraded
      // readers. Never pair the selected credential with that prior cache.
      if (selected.modelsCache) {
        entry.modelsCache = selected.modelsCache;
        entry.refreshedAt = selected.modelsCache.fetchedAt;
      } else {
        delete entry.modelsCache;
        delete entry.refreshedAt;
      }
    } else {
      entry = { ...entry, authType: 'oauth', authRef, templateId };
      delete entry.defaultAuthRef;
      delete entry.defaultModelsCache;
      delete entry.modelsCache;
      delete entry.refreshedAt;
    }

    const idx = registry.providers.findIndex(provider => provider.id === registryId);
    if (idx >= 0) registry.providers[idx] = entry;
    else registry.providers.push(entry);
    if (previousAuthRef && previousAuthRef !== authRef) {
      await queueCredentialDelete(previousAuthRef);
    }
    saveRegistry(registry);
    try {
      await cancelCredentialDelete(authRef);
    } catch {
      // Reconciliation below reports and retries the committed marker.
    }
    return entry;
  });
}

async function persistNativeOAuthCredential(
  providerId: string,
  cred: StoredOAuthCredential,
  accountName?: string,
  /**
   * `--new-registration`: also return the Sign in with ChatGPT sign-in this save displaces,
   * read under the same locks that publish the new one — so two overlapping runs on one
   * slot each see the sign-in the other just saved, not the one both started from.
   */
  captureDisplacedSiwc = false,
): Promise<{
  registryProvider: RegistryProvider;
  credentialCleanupPending: boolean;
  displacedSiwcSignIn?: { refreshToken: string; clientId: string };
}> {
  const registryId = toOAuthRegistryId(providerId);
  const account = accountName
    ? `oauth:provider:${registryId}:account:${accountName}`
    : `oauth:provider:${registryId}`;
  let displacedSiwcSignIn: { refreshToken: string; clientId: string } | undefined;
  const registryProvider = await withProviderMutationLock(registryId, async () => {
    const existingAuthRef = await withRegistryWriteLock(
      () => {
        const registry = loadRegistryStrict();
        const templateId = providerId.replace(/-oauth$/, '') || providerId;
        const existing = registry.providers.find(provider => provider.id === registryId);
        if (!existing && !getTemplateById(templateId)) {
          throw new Error(`Provider "${providerId}" is not in your registry and has no template`);
        }
        if (accountName && !existing) {
          throw new Error(
            `Provider "${registryId}" is not configured yet — run the default sign-in first: ${providerAuthCommand(registryId)}`,
          );
        }
        if (accountName && existing?.authType !== 'oauth') {
          throw new Error(
            `Provider "${registryId}" does not currently have a default OAuth sign-in — `
            + `run ${providerAuthCommand(registryId)} without --account first.`,
          );
        }
        return accountName
          ? existing ? getOAuthAccountSlot(existing, accountName)?.authRef : undefined
          : existing ? providerDefaultAuthRef(existing) : undefined;
      },
    );
    const authRef = credentialInstanceAuthRef(account);
    return withCredentialMutationLock(authRef, async () => {
      if (captureDisplacedSiwc) displacedSiwcSignIn = await currentSiwcSignIn(existingAuthRef);
      await journalCredentialWrite(authRef);
      let diagMsg = '';
      const saved =
        existingAuthRef === authRef
          ? await saveProviderCredential(authRef, oauthCredentialToKeychainJson(cred), msg => {
              diagMsg = msg;
            })
          : await provisionProviderCredential(authRef, oauthCredentialToKeychainJson(cred), msg => {
              diagMsg = msg;
            });
      if (!saved) {
        throw new Error(
          `Could not save OAuth tokens to the credential store${
            diagMsg ? ` — ${diagMsg}` : ' — check access and try again'
          }`,
        );
      }
      return accountName
        ? upsertOAuthAccountSlot(registryId, accountName, authRef, existingAuthRef)
        : upsertOAuthProvider(providerId, authRef, existingAuthRef);
    });
  });

  let credentialCleanupPending = true;
  try {
    const cleanup = await reconcilePendingCredentialDeletes();
    credentialCleanupPending =
      cleanup.pending.length > 0 || cleanup.persistenceError !== undefined;
  } catch {
    credentialCleanupPending = true;
  }
  return {
    registryProvider,
    credentialCleanupPending,
    ...(displacedSiwcSignIn ? { displacedSiwcSignIn } : {}),
  };
}

export async function authenticateProvider(
  providerId: string,
  options: ProviderAuthOptions = {},
): Promise<ProviderAuthResult> {
  const registryId = toOAuthRegistryId(providerId);
  const accountName = options.account === undefined ? undefined : validateOAuthAccountName(options.account);

  if (!supportsNativeOAuth(providerId)) {
    throw new Error('OAuth sign-in is available for chatgpt (Sign in with ChatGPT) and the deprecated openai Codex sign-in.');
  }
  const siwc = registryId === CHATGPT_SIWC_PROVIDER_ID;
  if (siwc && options.method === 'native') {
    throw new Error(`Sign in with ChatGPT has no device-code flow — it signs in through your browser. ${siwcRemoteSignInHint()}`);
  }
  if (options.newRegistration && !siwc) {
    throw new Error('--new-registration applies only to clodex providers auth chatgpt.');
  }

  if (accountName) {
    // Fail before probing (which writes/deletes a disposable credential) or
    // starting the interactive device-code ceremony. The locked check inside
    // persistNativeOAuthCredential remains authoritative against concurrent
    // provider replacements during the ceremony.
    const existing = loadRegistryStrict().providers.find(provider => provider.id === registryId);
    if (!existing) {
      throw new Error(
        `Provider "${registryId}" is not configured yet — run the default sign-in first: ${providerAuthCommand(registryId)}`,
      );
    }
    if (existing.authType !== 'oauth') {
      throw new Error(
        `Provider "${registryId}" does not currently have a default OAuth sign-in — `
        + `run ${providerAuthCommand(registryId)} without --account first.`,
      );
    }
  }
  if (!siwc) p.log.info(CODEX_SIGN_IN_DEPRECATION_NOTE);

  let storeDiagMsg = '';
  const storeReady = await probeProviderCredentialStore(oauthAuthRef(registryId), msg => {
    storeDiagMsg = msg;
  });
  if (!storeReady) {
    throw new Error(
      `Credential store is unavailable${storeDiagMsg ? `: ${storeDiagMsg}` : ''}. `
      + 'Set CLODEX_CREDENTIAL_HELPER to an absolute path to an external credential helper and try again.',
    );
  }

  let cred: StoredOAuthCredential;
  if (siwc) {
    // Re-authorize the slot's own registration when it has one; the slot is read
    // here, before the ceremony, and the locked save below stays authoritative.
    const current = loadRegistryStrict().providers.find(provider => provider.id === registryId);
    const slotAuthRef = current?.authType === 'oauth'
      ? accountName
        ? getOAuthAccountSlot(current, accountName)?.authRef
        : providerDefaultAuthRef(current)
      : undefined;
    const slotClientId = await savedSiwcClientId(slotAuthRef);
    cred = await runChatGptSiwcSignIn(
      options.newRegistration ? undefined : slotClientId,
      accountName,
      options.newRegistration ? slotClientId : undefined,
    );
  } else {
    cred = options.method === 'browser'
      ? await runNativeBrowserSignIn(providerId)
      : await runNativeDeviceCode(providerId);
  }
  const persisted = await persistNativeOAuthCredential(
    providerId,
    cred,
    accountName,
    siwc && options.newRegistration === true,
  );
  // After the save, never before: a revoked token is dead at once.
  await retireReplacedSiwcRegistration(persisted.displacedSiwcSignIn, cred);

  const refreshSpinner = p.spinner();
  refreshSpinner.start('Refreshing model list...');
  try {
    // A named sign-in invalidates that slot's account-specific cache, so
    // rebuild that exact slot even when another account currently wins. A
    // default sign-in with no stored slot likewise invalidates the top-level
    // cache and must ignore a one-process account selection. When a stored
    // slot remains active, its top-level cache is still valid and the normal
    // per-process selection can be refreshed instead.
    const accountOverride = accountName
      ?? (persisted.registryProvider.activeAuthAccount === undefined
        ? null
        : process.env[OAUTH_ACCOUNT_ENV] ?? null);
    const refreshResult = await refreshProviderModelsWithCredential(
      registryId,
      async provider => resolveProviderCredentialWithSource(
        provider.id,
        provider.authRef,
        undefined,
        { ignoreProviderOverride: true },
      ),
      accountOverride,
      { ignoreProviderOverride: true },
    );
    if (refreshResult.skipped) {
      refreshSpinner.stop(`Models not refreshed${refreshResult.reason ? ` — ${refreshResult.reason}` : ''}`);
    } else if (refreshResult.ok) {
      refreshSpinner.stop('Models refreshed');
      if (refreshResult.reason) p.log.warn(refreshResult.reason);
    } else {
      refreshSpinner.stop(`Could not refresh models${refreshResult.reason ? ` — ${refreshResult.reason}` : ''}`);
    }
  } catch {
    refreshSpinner.stop('Could not refresh models — run clodex providers refresh-models later');
  }

  return {
    providerId: registryId,
    credential: cred,
    registryProvider: persisted.registryProvider,
    credentialCleanupPending: persisted.credentialCleanupPending,
  };
}

export function providerAuthHelpText(): string {
  return `${pc.bold('clodex providers auth')} — sign in with OAuth

${pc.bold('Usage:')}
  clodex providers auth chatgpt
  clodex providers auth chatgpt --account work
  clodex providers auth chatgpt [--account work] --new-registration
  clodex providers auth openai            (deprecated)
  clodex providers auth openai --browser  (deprecated)

${pc.bold('Sign in with ChatGPT (recommended):')}
  chatgpt   Uses your ChatGPT plan through OpenAI's Sign in with ChatGPT. Signs
            in through a browser on THIS machine (--browser is accepted and
            changes nothing); there is no device code, because ChatGPT redirects
            back to 127.0.0.1. Over SSH, forward the callback port first —
            ssh -L 1455:127.0.0.1:1455 <host> — then open the printed URL in
            your local browser (if 1455 was busy, forward the port shown in the
            URL's redirect_uri). OpenAI's terms let clodex offer these models to
            Claude Code only. You can disable clodex any time in ChatGPT's
            settings. While it is disabled, model requests are refused with a
            usage-limit message; signing in and token refresh still work.

  Signing in again reuses the same app registration. If that keeps failing,
  for example because the sign-in is for a different ChatGPT account:
  --new-registration   register the slot anew. clodex may then appear twice in
                       ChatGPT's settings; the earlier entry can be disabled
                       there.

${pc.bold('Codex sign-in (deprecated):')}
  openai    ChatGPT Plus/Pro through the Codex client's sign-in. Still works;
            switch to chatgpt. Device code by default (works on SSH/VPS);
            --browser signs in through your browser instead — use it when your
            workspace admin has disabled device code authorization.

${pc.bold('Named accounts:')}
  --account <name>   store an additional ChatGPT account under a named slot
                     (the default sign-in is untouched). Select one at launch:
                     CLODEX_OAUTH_ACCOUNT=work clodex claude
                     The variable covers both ChatGPT sign-ins. If one has the
                     account, the other is left out of the launch if it has
                     named accounts but not this one (with a warning). If
                     neither has it, a sign-in with named accounts fails the
                     launch. A sign-in with no named accounts ignores the
                     variable and uses its default sign-in.`;
}
