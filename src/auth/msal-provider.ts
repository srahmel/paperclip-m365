import {
  InteractionRequiredAuthError,
  PublicClientApplication,
  ServerError,
  type AccountInfo,
  type AuthenticationResult,
} from "@azure/msal-node";
import {
  ConnectionAccessError,
  MicrosoftAuthError,
  type MicrosoftAccount,
  type MicrosoftAuthProvider,
} from "./connection-manager.js";
import { isTransientTokenError } from "./transient-token-error.js";

const MICROSOFT_AUTHORITY = "https://login.microsoftonline.com";
type MsalApplication = Pick<
  PublicClientApplication,
  "acquireTokenByDeviceCode" | "acquireTokenSilent" | "getTokenCache"
>;
type MsalApplicationFactory = (
  config: ConstructorParameters<typeof PublicClientApplication>[0],
) => MsalApplication;

export class MsalDeviceCodeProvider implements MicrosoftAuthProvider {
  readonly #clientId: string;
  readonly #signInScopes: string[];
  readonly #now: () => Date;
  readonly #createApplication: MsalApplicationFactory;

  constructor(input: {
    clientId: string;
    signInScopes: string[];
    now?: () => Date;
    createApplication?: MsalApplicationFactory;
  }) {
    this.#clientId = input.clientId;
    this.#signInScopes = [...input.signInScopes];
    this.#now = input.now ?? (() => new Date());
    this.#createApplication = input.createApplication ?? ((config) => new PublicClientApplication(config));
  }

  async signIn(input: Parameters<MicrosoftAuthProvider["signIn"]>[0]) {
    const application = this.#application(input.expectedTenantId);
    if (input.serializedCache) {
      application.getTokenCache().deserialize(input.serializedCache);
    }

    const request: Parameters<MsalApplication["acquireTokenByDeviceCode"]>[0] = {
      scopes: this.#signInScopes,
      cancel: input.signal?.aborted === true,
      deviceCodeCallback: (response) => {
        input.onChallenge?.({
          userCode: response.userCode,
          verificationUri: response.verificationUri,
          expiresAt: new Date(this.#now().getTime() + response.expiresIn * 1_000).toISOString(),
        });
      },
    };
    const cancel = () => { request.cancel = true; };
    input.signal?.addEventListener("abort", cancel, { once: true });
    let result: AuthenticationResult | null;
    try {
      result = await application.acquireTokenByDeviceCode(request);
    } finally {
      input.signal?.removeEventListener("abort", cancel);
    }
    const account = requireAccount(result);
    return {
      account: toMicrosoftAccount(account),
      serializedCache: application.getTokenCache().serialize(),
    };
  }

  async acquireToken(input: Parameters<MicrosoftAuthProvider["acquireToken"]>[0]) {
    throwIfAborted(input.signal);
    const application = this.#application(input.account.tenantId);
    application.getTokenCache().deserialize(input.serializedCache);
    const cachedAccount = await application.getTokenCache().getAccountByHomeId(input.account.homeAccountId);
    if (!cachedAccount || cachedAccount.tenantId !== input.account.tenantId) {
      throw new MicrosoftAuthError("interaction_required");
    }
    try {
      const result = await abortable(application.acquireTokenSilent({
        account: cachedAccount,
        scopes: [...input.scopes],
        forceRefresh: input.forceRefresh === true,
      }), input.signal);
      return {
        ["accessToken"]: result.accessToken,
        serializedCache: application.getTokenCache().serialize(),
      };
    } catch (error) {
      throwIfAborted(input.signal);
      if (!(error instanceof InteractionRequiredAuthError) && isTransientTokenError(error)) {
        throw new ConnectionAccessError("token_temporarily_unavailable");
      }
      // An expired refresh grant by itself is not evidence of revoked consent.
      if ((error instanceof ServerError || error instanceof InteractionRequiredAuthError) &&
          (error.errorCode === "consent_required" || error.subError === "consent_required")) {
        throw new MicrosoftAuthError("consent_revoked");
      }
      if (error instanceof InteractionRequiredAuthError || error instanceof ServerError) {
        throw new MicrosoftAuthError("interaction_required");
      }
      throw error;
    }
  }

  #application(tenantId: string): MsalApplication {
    return this.#createApplication({
      auth: {
        clientId: this.#clientId,
        authority: `${MICROSOFT_AUTHORITY}/${encodeURIComponent(tenantId)}`,
      },
      system: {
        loggerOptions: {
          loggerCallback: () => undefined,
          piiLoggingEnabled: false,
        },
      },
    });
  }
}

async function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    let aborted = false;
    let abortReason: unknown;
    const abort = () => {
      aborted = true;
      abortReason = signal.reason ?? new Error("operation_aborted");
    };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => aborted ? reject(abortReason) : resolve(value),
      (error) => reject(aborted ? abortReason : error),
    ).finally(() => signal.removeEventListener("abort", abort));
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("operation_aborted");
}

function requireAccount(result: AuthenticationResult | null): AccountInfo {
  if (!result?.account) throw new MicrosoftAuthError("interaction_required");
  return result.account;
}

function toMicrosoftAccount(account: AccountInfo): MicrosoftAccount {
  return {
    homeAccountId: account.homeAccountId,
    tenantId: account.tenantId,
    username: account.username,
  };
}
