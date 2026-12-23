// Synthetic browser fixture. No Microsoft, Paperclip or other remote requests.
import { createServer } from "node:http";
import { once } from "node:events";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
const root = resolve(import.meta.dirname, "..");
const html = `<!doctype html><html lang="de"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>M365 synthetic UI check</title>
<style>
  :root { color-scheme: light; --background: #fff; --foreground: #202020; --border: #e5e5e5; --card: #fff; --primary: #171717; --primary-foreground: #fafafa; --input: #e5e5e5; --muted-foreground: #737373; }
  @media (prefers-color-scheme: dark) {
    :root { color-scheme: dark; --background: #191919; --foreground: #fafafa; --border: #404040; --card: #171717; --primary: #ebebeb; --primary-foreground: #171717; --input: #404040; --muted-foreground: #a3a3a3; }
  }
  body { font: 16px system-ui; margin: 20px; max-width: 1000px; background: var(--background); color: var(--foreground); }
  button, input, select, textarea { font: inherit; max-width: 100%; box-sizing: border-box; }
  button { background: transparent; color: inherit; border: 0; padding: 0; }
  input::file-selector-button { background: transparent; color: inherit; border: 0; padding: 0; }
  label { display: block; }
  input, textarea { display: block; width: 100%; }
  input[type=checkbox] { display: inline; width: auto; }
  pre, dd { overflow-wrap: anywhere; }
  dd { margin-left: 1rem; }
  fieldset { min-width: 0; }
</style>
<div id="root"></div><script type="module" src="/preview.js"></script></html>`;

export async function startUiPreview(port = 3199) {
  const { outputFiles } = await esbuild.build({ entryPoints: [resolve(root, "tests/ui-preview.jsx")], write: false, bundle: true,
    platform: "browser", format: "esm", jsx: "automatic", alias: { "@paperclipai/plugin-sdk/ui": resolve(root, "tests/ui-preview-sdk.jsx") } });
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    response.setHeader("Cache-Control", "no-store");
    if (request.method === "GET" && url.pathname === "/api/plugins/srahmel.m365/config") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ companyId: url.searchParams.get("companyId"), configJson: {
        microsoftTenantId: "66666666-6666-4666-8666-666666666666",
        microsoftClientId: "77777777-7777-4777-8777-777777777777",
        cacheEncryptionKey: { type: "secret_ref", secretId: "88888888-8888-4888-8888-888888888888" }, signInScopes: ["User.Read"],
      } }));
      return;
    }
    if (request.method === "GET" && /^\/api\/companies\/[^/]+\/secrets$/.test(url.pathname)) {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify([
        { id: "88888888-8888-4888-8888-888888888888", name: "M365_TOKEN_CACHE_KEY", key: "m365_token_cache_key", description: "Synthetic cache key", status: "active" },
        { id: "99999999-9999-4999-8999-999999999999", name: "SYNTHETIC_OTHER", key: "synthetic_other", description: null, status: "active" },
      ]));
      return;
    }
    if (request.method !== "GET" || !["/", "/TST/issues/TST-21", "/TST/emails", "/TST/decisions", "/TST/company/settings/instance/plugins/srahmel.m365", "/preview.js"].includes(url.pathname)) { response.writeHead(404); response.end(); return; }
    response.setHeader("Content-Type", url.pathname === "/preview.js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8");
    response.end(url.pathname === "/preview.js" ? outputFiles[0].text : html);
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { origin } = await startUiPreview();
  process.stdout.write(`Synthetic UI fixture: ${origin}\n`);
}
