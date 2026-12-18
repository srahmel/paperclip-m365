import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { isInvocationConflict } from "../host-scope.js";

export type ConnectionStatus =
  | "pending"
  | "connected"
  | "interaction_required"
  | "consent_revoked"
  | "blocked"
  | "disconnected";

export type ConnectionErrorCode =
  | "cache_conflict"
  | "cache_invalid"
  | "consent_revoked"
  | "interaction_required"
  | "storage_unavailable"
  | "provider_unavailable"
  | "key_unavailable"
  | "tenant_mismatch"
  | "account_mismatch";

export interface MicrosoftAccount {
  homeAccountId: string;
  tenantId: string;
  username: string;
}

export interface ConnectionRecord {
  id: string;
  companyId: string;
  displayName: string;
  shareable: boolean;
  expectedTenantId: string;
  tenantId: string | null;
  homeAccountId: string | null;
  accountUsername: string | null;
  ownerUserId?: string | null;
  status: ConnectionStatus;
  errorCode: ConnectionErrorCode | null;
  generation: number;
  createdAt: string;
  updatedAt: string;
}

export interface EncryptedCache {
  algorithm: "aes-256-gcm";
  keyVersion: string;
  iv: string;
  ciphertext: string;
  authenticationTag: string;
}

export interface CacheKey {
  value: string;
  version: string;
}

export interface ConnectionStore {
  create(connection: ConnectionRecord): Promise<void>;
  find(companyId: string, connectionId: string): Promise<ConnectionRecord | null>;
  update(connection: ConnectionRecord, expectedGeneration: number): Promise<boolean>;
  readCache(
    companyId: string,
    connectionId: string,
  ): Promise<{ envelope: EncryptedCache; version: number } | null>;
  compareAndSwapCache(
    companyId: string,
    connectionId: string,
    connectionGeneration: number,
    expectedVersion: number,
    envelope: EncryptedCache,
  ): Promise<number | null>;
  disconnect(companyId: string, connectionId: string, updatedAt: string): Promise<boolean>;
}

export interface MicrosoftAuthProvider {
  signIn(input: {
    connectionId: string;
    expectedTenantId: string;
    serializedCache: string | null;
    onChallenge?: (challenge: { userCode: string; verificationUri: string; expiresAt: string }) => void;
    signal?: AbortSignal;
  }): Promise<{ account: MicrosoftAccount; serializedCache: string }>;
  acquireToken(input: {
    account: MicrosoftAccount;
    scopes: string[];
    serializedCache: string;
    signal?: AbortSignal;
    forceRefresh?: boolean;
  }): Promise<{ ["accessToken"]: string; serializedCache: string }>;
}

export class ConnectionAccessError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ConnectionAccessError";
  }
}

export class MicrosoftAuthError extends Error {
  constructor(readonly code: "interaction_required" | "consent_revoked") {
    super(code);
    this.name = "MicrosoftAuthError";
  }
}

type PersistSignIn = (save: () => Promise<ConnectionRecord>) => Promise<ConnectionRecord>;

export class ConnectionManager {
  readonly #store: ConnectionStore;
  readonly #provider: MicrosoftAuthProvider;
  readonly #resolveCacheKey: (companyId: string) => Promise<CacheKey>;
  readonly #now: () => Date;
  readonly #trackOperation: <T>(operation: () => Promise<T>) => Promise<T>;

  constructor(dependencies: {
    store: ConnectionStore;
    provider: MicrosoftAuthProvider;
    resolveCacheKey: (companyId: string) => Promise<CacheKey>;
    now?: () => Date;
    trackOperation?: <T>(operation: () => Promise<T>) => Promise<T>;
  }) {
    // Never allow database-driver text (queries, connection strings, values) across this boundary.
    const store = dependencies.store;
    const safe = async <T>(operation: () => Promise<T>): Promise<T> => {
      try { return await operation(); }
      catch { throw new ConnectionAccessError("storage_unavailable"); }
    };
    this.#store = {
      create: (...args) => safe(() => store.create(...args)),
      find: (...args) => safe(() => store.find(...args)),
      update: (...args) => safe(() => store.update(...args)),
      readCache: (...args) => safe(() => store.readCache(...args)),
      compareAndSwapCache: (...args) => safe(() => store.compareAndSwapCache(...args)),
      disconnect: (...args) => safe(() => store.disconnect(...args)),
    };
    this.#provider = dependencies.provider;
    this.#resolveCacheKey = dependencies.resolveCacheKey;
    this.#now = dependencies.now ?? (() => new Date());
    this.#trackOperation = dependencies.trackOperation ?? (async (operation) => operation());
  }

  async createAndSignIn(input: {
    companyId: string;
    connectionId: string;
    expectedTenantId: string;
    displayName: string;
    shareable: boolean;
    onChallenge?: (challenge: { userCode: string; verificationUri: string; expiresAt: string }) => void;
    signal?: AbortSignal;
  }): Promise<ConnectionRecord> {
    const connection = await this.createPendingConnection(input);
    return this.signIn(connection, input.onChallenge, input.signal);
  }

  async createPendingConnection(input: {
    companyId: string;
    connectionId: string;
    expectedTenantId: string;
    displayName: string;
    shareable: boolean;
  }): Promise<ConnectionRecord> {
    const timestamp = this.#now().toISOString();
    const connection: ConnectionRecord = {
      id: input.connectionId,
      companyId: input.companyId,
      displayName: input.displayName,
      shareable: input.shareable,
      expectedTenantId: input.expectedTenantId,
      tenantId: null,
      homeAccountId: null,
      accountUsername: null,
      status: "pending",
      errorCode: null,
      generation: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await this.#store.create(connection);
    return structuredClone(connection);
  }

  async reactivateAndSignIn(
    companyId: string,
    connectionId: string,
    onChallenge?: (challenge: { userCode: string; verificationUri: string; expiresAt: string }) => void,
    signal?: AbortSignal,
  ): Promise<ConnectionRecord> {
    const connection = await this.prepareReactivation(companyId, connectionId);
    return this.signIn(connection, onChallenge, signal);
  }

  async prepareReactivation(companyId: string, connectionId: string, userId?: string): Promise<ConnectionRecord> {
    const connection = await this.#store.find(companyId, connectionId);
    if (!connection) throw new ConnectionAccessError("connection_not_found");
    if (userId && connection.ownerUserId && connection.ownerUserId !== userId) throw new ConnectionAccessError("approval_forbidden");
    await this.#store.disconnect(companyId, connectionId, this.#now().toISOString());
    connection.generation += 1;
    // Retain the account binding across reauthentication: existing agent grants
    // must never silently transfer to a different user in the same tenant.
    connection.status = "pending";
    connection.errorCode = null;
    connection.updatedAt = this.#now().toISOString();
    if (!await this.#store.update(connection, connection.generation)) {
      throw new ConnectionAccessError("operation_invalidated");
    }
    return structuredClone(connection);
  }

  async signIn(
    connection: ConnectionRecord,
    onChallenge?: (challenge: { userCode: string; verificationUri: string; expiresAt: string }) => void,
    signal?: AbortSignal,
    finalize: PersistSignIn = (save) => save(),
    signingUserId?: string,
  ): Promise<ConnectionRecord> {
    return this.#signIn(connection, onChallenge, signal, (save) => finalize(async () => {
      if (signal?.aborted) throw new ConnectionAccessError("operation_invalidated");
      try {
        return await save();
      } catch (error) {
        if (error instanceof ConnectionAccessError && error.code === "storage_unavailable") {
          // A total outage cannot persist its own diagnostic. Best effort only, generation guarded.
          try { await this.#block(connection, "storage_unavailable"); } catch { /* preserve sanitized failure */ }
        }
        throw error;
      }
    }), signingUserId);
  }

  async #signIn(
    connection: ConnectionRecord,
    onChallenge: ((challenge: { userCode: string; verificationUri: string; expiresAt: string }) => void) | undefined,
    signal: AbortSignal | undefined,
    persist: PersistSignIn,
    signingUserId?: string,
  ): Promise<ConnectionRecord> {
    let key: CacheKey;
    try {
      key = await this.#resolveCacheKey(connection.companyId);
      decodeCacheKey(key.value);
    } catch (error) {
      if (error instanceof ConnectionAccessError && error.code === "key_rate_limited") throw error;
      return persist(async () => {
        await this.#block(connection, "key_unavailable");
        throw new ConnectionAccessError("key_unavailable");
      });
    }

    let result: { account: MicrosoftAccount; serializedCache: string };
    try {
      result = await this.#provider.signIn({
        connectionId: connection.id,
        expectedTenantId: connection.expectedTenantId,
        serializedCache: null,
        onChallenge,
        signal,
      });
    } catch (error) {
      return persist(async () => {
        if (error instanceof MicrosoftAuthError) {
          connection.status = error.code;
          connection.errorCode = error.code;
          connection.updatedAt = this.#now().toISOString();
          if (!await this.#store.update(connection, connection.generation)) {
            throw new ConnectionAccessError("operation_invalidated");
          }
          throw new ConnectionAccessError(error.code);
        }
        await this.#block(connection, "provider_unavailable");
        throw new ConnectionAccessError("provider_unavailable");
      });
    }
    const account = result.account;
    if (account.tenantId !== connection.expectedTenantId) {
      return persist(async () => {
        await this.#block(connection, "tenant_mismatch");
        throw new ConnectionAccessError("tenant_mismatch");
      });
    }

    if (connection.homeAccountId && (account.homeAccountId !== connection.homeAccountId ||
      account.tenantId !== connection.tenantId)) {
      return persist(async () => {
        await this.#block(connection, "account_mismatch");
        throw new ConnectionAccessError("account_mismatch");
      });
    }
    const envelope = encryptCache(result.serializedCache, key, connection.companyId, connection.id);
    return persist(async () => {
      const cacheVersion = await this.#store.compareAndSwapCache(
        connection.companyId,
        connection.id,
        connection.generation,
        0,
        envelope,
      );
      if (cacheVersion === null) throw new ConnectionAccessError("operation_invalidated");

      connection.tenantId = account.tenantId;
      connection.homeAccountId = account.homeAccountId;
      connection.accountUsername = account.username;
      connection.ownerUserId ??= signingUserId;
      connection.status = "connected";
      connection.updatedAt = this.#now().toISOString();
      if (!await this.#store.update(connection, connection.generation)) {
        throw new ConnectionAccessError("operation_invalidated");
      }
      return structuredClone(connection);
    });
  }

  async getStatus(companyId: string, connectionId: string): Promise<ConnectionRecord> {
    const connection = await this.#store.find(companyId, connectionId);
    if (!connection) throw new ConnectionAccessError("connection_not_found");
    return connection;
  }

  async acquireAccessToken(
    companyId: string,
    connectionId: string,
    scopes: string[],
    signal?: AbortSignal,
    forceRefresh = false,
  ): Promise<string> {
    return this.#trackOperation(() => this.#acquireAccessToken(companyId, connectionId, scopes, signal, forceRefresh));
  }

  async #acquireAccessToken(
    companyId: string,
    connectionId: string,
    scopes: string[],
    signal: AbortSignal | undefined,
    forceRefresh: boolean,
  ): Promise<string> {
    if (signal?.aborted) throw new ConnectionAccessError("operation_invalidated");
    const connection = await this.#store.find(companyId, connectionId);
    if (!connection) throw new ConnectionAccessError("connection_not_found");
    if (connection.status !== "connected") {
      throw new ConnectionAccessError("connection_unavailable");
    }

    let key: CacheKey;
    try {
      key = await this.#resolveCacheKey(companyId);
      decodeCacheKey(key.value);
    } catch (error) {
      if (signal?.aborted || isInvocationConflict(error)) throw new ConnectionAccessError("operation_invalidated");
      if (error instanceof ConnectionAccessError && error.code === "key_rate_limited") throw error;
      await this.#block(connection, "key_unavailable");
      throw new ConnectionAccessError("key_unavailable");
    }

    const storedCache = await this.#store.readCache(companyId, connectionId);
    if (!storedCache) {
      await this.#block(connection, "cache_invalid");
      throw new ConnectionAccessError("cache_invalid");
    }

    let serializedCache: string;
    try {
      serializedCache = decryptCache(storedCache.envelope, key, companyId, connectionId);
    } catch {
      await this.#block(connection, "cache_invalid");
      throw new ConnectionAccessError("cache_invalid");
    }

    if (!connection.homeAccountId || !connection.tenantId || !connection.accountUsername) {
      await this.#block(connection, "cache_invalid");
      throw new ConnectionAccessError("cache_invalid");
    }

    let result: { ["accessToken"]: string; serializedCache: string };
    try {
      if (signal?.aborted) throw new ConnectionAccessError("operation_invalidated");
      result = await this.#provider.acquireToken({
        account: {
          homeAccountId: connection.homeAccountId,
          tenantId: connection.tenantId,
          username: connection.accountUsername,
        },
        scopes: [...scopes],
        serializedCache,
        signal,
        forceRefresh,
      });
    } catch (error) {
      if (signal?.aborted || isInvocationConflict(error)) throw new ConnectionAccessError("operation_invalidated");
      if (error instanceof ConnectionAccessError && error.code === "token_temporarily_unavailable") throw error;
      if (error instanceof MicrosoftAuthError) {
        connection.status = error.code;
        connection.errorCode = error.code;
        connection.updatedAt = this.#now().toISOString();
        if (!await this.#store.update(connection, connection.generation)) {
          throw new ConnectionAccessError("operation_invalidated");
        }
        throw new ConnectionAccessError(error.code);
      }
      await this.#block(connection, "provider_unavailable");
      throw new ConnectionAccessError("provider_unavailable");
    }

    if (signal?.aborted) throw new ConnectionAccessError("operation_invalidated");
    if (typeof result.accessToken !== "string" || !result.accessToken || result.accessToken.length > 32768 || /[\s\x00]/.test(result.accessToken)) {
      throw new ConnectionAccessError("token_temporarily_unavailable");
    }
    const nextEnvelope = encryptCache(result.serializedCache, key, companyId, connectionId);
    const nextVersion = await this.#store.compareAndSwapCache(
      companyId,
      connectionId,
      connection.generation,
      storedCache.version,
      nextEnvelope,
    );
    if (nextVersion === null) {
      const current = await this.#store.find(companyId, connectionId);
      throw new ConnectionAccessError(
        !current || current.generation !== connection.generation || current.status !== "connected"
          ? "operation_invalidated"
          : "cache_conflict",
      );
    }
    return result.accessToken;
  }

  async disconnect(companyId: string, connectionId: string): Promise<void> {
    const disconnected = await this.#store.disconnect(
      companyId,
      connectionId,
      this.#now().toISOString(),
    );
    if (!disconnected) throw new ConnectionAccessError("connection_not_found");
  }

  async #block(connection: ConnectionRecord, errorCode: ConnectionErrorCode): Promise<void> {
    connection.status = "blocked";
    connection.errorCode = errorCode;
    connection.updatedAt = this.#now().toISOString();
    if (!await this.#store.update(connection, connection.generation)) {
      throw new ConnectionAccessError("operation_invalidated");
    }
  }
}

export function encryptCache(
  plaintext: string,
  key: CacheKey,
  companyId: string,
  connectionId: string,
): EncryptedCache {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", decodeCacheKey(key.value), iv);
  cipher.setAAD(Buffer.from(`${companyId}\0${connectionId}\0${key.version}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    algorithm: "aes-256-gcm",
    keyVersion: key.version,
    iv: iv.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    authenticationTag: cipher.getAuthTag().toString("base64"),
  };
}

export function decryptCache(
  envelope: EncryptedCache,
  key: CacheKey,
  companyId: string,
  connectionId: string,
): string {
  if (envelope.algorithm !== "aes-256-gcm" || envelope.keyVersion !== key.version) {
    throw new ConnectionAccessError("cache_invalid");
  }
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      decodeCacheKey(key.value),
      Buffer.from(envelope.iv, "base64"),
    );
    decipher.setAAD(Buffer.from(`${companyId}\0${connectionId}\0${key.version}`, "utf8"));
    decipher.setAuthTag(Buffer.from(envelope.authenticationTag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new ConnectionAccessError("cache_invalid");
  }
}

export function decodeCacheKey(secret: string): Buffer {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(secret)) {
    throw new ConnectionAccessError("key_unavailable");
  }
  const decoded = Buffer.from(secret, "base64");
  if (decoded.length !== 32 || decoded.toString("base64") !== secret) {
    throw new ConnectionAccessError("key_unavailable");
  }
  return decoded;
}
