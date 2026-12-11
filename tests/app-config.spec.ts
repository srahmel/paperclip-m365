import { describe, expect, it, vi } from "vitest";
import { appConfigErrorMessage, appFields, configReady, filterSecrets, loadAppConfig, loadCompanySecrets, readOnlyPilotScopes, sameConfigValue, saveAppConfig, secretLabel } from "../src/ui/app-config.js";

const companyId = "test-company";
const fields = { microsoftTenantId: "11111111-1111-4111-8111-111111111111", microsoftClientId: "22222222-2222-4222-8222-222222222222", secretId: "existing-secret" };
const config = { ...fields, cacheEncryptionKey: { type: "secret_ref", secretId: fields.secretId, version: 2 }, signInScopes: ["User.Read"], futureSetting: { enabled: true } };
function response(configJson: unknown, status = 200) { return new Response(JSON.stringify({ companyId, configJson }), { status }); }

describe("host app configuration", () => {
  it("confirms JSONB responses with reordered nested object keys", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response(config)).mockResolvedValueOnce(response({
      ...config, cacheEncryptionKey: { version: 2, secretId: fields.secretId, type: "secret_ref" },
    }));
    await expect(saveAppConfig(companyId, fields, fetcher)).resolves.toEqual(config);
    expect(sameConfigValue({ a: [{ b: 1, c: 2 }] }, { a: [{ c: 2, b: 1 }] })).toBe(true);
    expect(sameConfigValue(["User.Read", "Mail.Read"], ["Mail.Read", "User.Read"])).toBe(false);
    expect(sameConfigValue({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameConfigValue({ a: null }, {})).toBe(false);
  });

  it.each([
    [401, "arbitrary sensitive server content", "session"],
    [403, "arbitrary sensitive server content", "administrator"],
    [400, "Invalid secret_ref binding at cacheEncryptionKey", "secret reference"],
    [400, "Configuration does not match the plugin's instanceConfigSchema", "format"],
    [500, "arbitrary sensitive server content", "request failed"],
  ])("shows sanitized diagnostics for HTTP %s", async (status, error, expected) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error }), { status: Number(status) }));
    try { await loadAppConfig(companyId, fetcher); throw new Error("Expected rejection"); }
    catch (failure) {
      const message = appConfigErrorMessage(failure, false);
      expect(message).toContain(expected);
      expect(message).toContain(`HTTP ${status}`);
      expect(message).not.toContain("arbitrary sensitive server content");
    }
  });
  it("loads only the company-scoped host endpoint with session credentials", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response(config));
    expect(await loadAppConfig(companyId, fetcher)).toEqual(config);
    expect(fetcher).toHaveBeenCalledWith(`/api/plugins/srahmel.m365/config?companyId=${companyId}`, expect.objectContaining({ credentials: "same-origin", redirect: "error", cache: "no-store" }));
  });

  it("preserves fresh unknown settings, scopes and a concurrently changed secret reference", async () => {
    const latest = { ...config, cacheEncryptionKey: { type: "secret_ref", secretId: "new-reference", version: 7 } };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response(latest)).mockImplementationOnce(async (_, init) => response(JSON.parse(String(init?.body)).configJson));
    expect(await saveAppConfig(companyId, fields, fetcher)).toEqual(latest);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1][0]).toBe("/api/plugins/srahmel.m365/config");
  });

  it("saves IDs and explicitly selected pilot scopes without requiring or creating a key", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("null")).mockImplementationOnce(async (_, init) => response(JSON.parse(String(init?.body)).configJson));
    const saved = await saveAppConfig(companyId, { ...fields, secretId: "" }, fetcher, { useReadOnlyPilot: true });
    expect(saved.signInScopes).toEqual(readOnlyPilotScopes);
    expect(saved).not.toHaveProperty("cacheEncryptionKey");
    expect(configReady(saved)).toBe(false);
  });

  it("changes only an explicitly edited secret reference and preserves an empty input", async () => {
    for (const secretId of ["33333333-3333-4333-8333-333333333333", ""]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response(config)).mockImplementationOnce(async (_, init) => response(JSON.parse(String(init?.body)).configJson));
      const saved = await saveAppConfig(companyId, { ...fields, secretId }, fetcher, { updateSecret: true });
      expect(saved.cacheEncryptionKey).toEqual(secretId ? { type: "secret_ref", secretId, version: "latest" } : config.cacheEncryptionKey);
    }
  });

  it.each([401, 403, 500])("rejects HTTP %s on save", async (status) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response(config)).mockResolvedValueOnce(response(config, status));
    await expect(saveAppConfig(companyId, fields, fetcher)).rejects.toThrow();
  });

  it.each(["null", "{}", "<html>Login</html>", JSON.stringify({ companyId: "another-company", configJson: config }), JSON.stringify({ companyId, configJson: { microsoftTenantId: fields.microsoftTenantId, microsoftClientId: fields.microsoftClientId } })])("rejects unconfirmed save response %s", async (body) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response(config)).mockResolvedValueOnce(new Response(body));
    await expect(saveAppConfig(companyId, fields, fetcher)).rejects.toThrow();
  });

  it("does not write when the fresh read fails or IDs are invalid", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response(config, 403));
    await expect(saveAppConfig(companyId, fields, fetcher)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockClear();
    await expect(saveAppConfig(companyId, { ...fields, microsoftClientId: "invalid" }, fetcher)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("requires all prerequisites and never exposes a legacy raw key as a reference", () => {
    expect(configReady(config)).toBe(true);
    for (const invalid of [{ ...config, signInScopes: [] }, { ...config, cacheEncryptionKey: "raw-secret" }, { ...config, cacheEncryptionKey: { type: "secret_ref", secretId: "x", version: 0 } }]) expect(configReady(invalid)).toBe(false);
    expect(appFields({ cacheEncryptionKey: "raw-secret" }).secretId).toBe("");
  });

  it("rejects a secret key or name before writing", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response(config));
    const failure = await saveAppConfig(companyId, { ...fields, secretId: "m365_token_cache_key" }, fetcher, { updateSecret: true }).catch((error: unknown) => error);
    expect(appConfigErrorMessage(failure, false)).toContain("not a secret ID");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("cache-key secret picker", () => {
  const secretId = "2cac675e-7e3b-4aad-9212-f0ff63e5f325";
  const rows = [
    { id: secretId, companyId, name: "M365_TOKEN_CACHE_KEY", key: "m365_token_cache_key", description: "Token cache", status: "active", value: "never-shown" },
    { id: "44444444-4444-4444-8444-444444444444", companyId, name: "OPENAI_API_KEY", key: "openai_api_key", description: null, status: "active" },
    { id: "not-a-uuid", companyId, name: "Broken", key: "broken", status: "active" },
    { id: "55555555-5555-4555-8555-555555555555", companyId: "another-company", name: "Foreign", key: "foreign", status: "active" },
  ];

  it("loads only identifying metadata from the company-scoped secrets endpoint", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(rows)));
    const options = await loadCompanySecrets(companyId, fetcher);
    expect(fetcher).toHaveBeenCalledWith(`/api/companies/${companyId}/secrets`, expect.objectContaining({ credentials: "same-origin", redirect: "error" }));
    expect(options.map((option) => option.id)).toEqual([secretId, "44444444-4444-4444-8444-444444444444"]);
    expect(JSON.stringify(options)).not.toContain("never-shown");
    expect(secretLabel(options[0])).toBe("M365_TOKEN_CACHE_KEY (m365_token_cache_key)");
  });

  it("searches by name, key, description and ID", async () => {
    const options = await loadCompanySecrets(companyId, vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(rows))));
    for (const query of ["m365", "token_cache", "TOKEN cache", "2cac675e"]) expect(filterSecrets(options, query).map((option) => option.id)).toEqual([secretId]);
    expect(filterSecrets(options, "")).toHaveLength(2);
    expect(filterSecrets(options, "missing")).toEqual([]);
  });

  it.each([[401, "session"], [403, "administrator"], [500, "request failed"]])("reports HTTP %s when secrets cannot be listed", async (status, expected) => {
    const failure = await loadCompanySecrets(companyId, vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { status: Number(status) }))).catch((error: unknown) => error);
    expect(appConfigErrorMessage(failure, false)).toContain(expected);
  });
});