import { createHash, randomUUID } from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../app.js";
import { hashToken, newToken, safeEqual } from "../auth/tokens.js";
import { connectorKeys, oauthClients, oauthTokens, users } from "../db/schema.js";

/**
 * Sign-in for the read-only connector, as remote MCP servers in claude.ai expect it: OAuth 2.1 with
 * dynamic client registration and PKCE. The person proves themselves on the authorisation page with
 * their connector key; nothing of the app's own sign-in is involved, and a token from here opens
 * nothing but the connector.
 */

const CODE_TTL = 5 * 60 * 1000;
const ACCESS_TTL = 30 * 24 * 3600 * 1000;
const REFRESH_TTL = 365 * 24 * 3600 * 1000;

export interface ConnectorUser {
  userId: string;
  name: string;
  keyId: string;
}

const strict = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };

export function baseUrl(ctx: AppContext): string {
  return ctx.config.PUBLIC_BASE_URL.replace(/\/$/, "");
}

function allowedRedirects(ctx: AppContext): string[] {
  return ctx.config.MCP_REDIRECT_URIS.split(",").map((s) => s.trim()).filter(Boolean);
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function oauthError(reply: FastifyReply, status: number, error: string, description: string) {
  return reply.code(status).header("cache-control", "no-store").send({ error, error_description: description });
}

/** Resolve a bearer token of the connector. Anything else, an app session included, is no one here. */
export async function connectorUser(ctx: AppContext, req: FastifyRequest): Promise<ConnectorUser | null> {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  const [row] = await ctx.db
    .select({ userId: users.id, name: users.name, keyId: connectorKeys.id })
    .from(oauthTokens)
    .innerJoin(connectorKeys, eq(connectorKeys.id, oauthTokens.keyId))
    .innerJoin(users, eq(users.id, connectorKeys.userId))
    .where(and(eq(oauthTokens.tokenHash, hashToken(header.slice(7).trim())), eq(oauthTokens.kind, "access"), gt(oauthTokens.expiresAt, new Date()), isNull(connectorKeys.revokedAt)))
    .limit(1);
  if (!row) return null;
  await ctx.db.update(connectorKeys).set({ lastUsedAt: new Date() }).where(eq(connectorKeys.id, row.keyId));
  return row;
}

export function unauthorized(ctx: AppContext, reply: FastifyReply) {
  return reply
    .code(401)
    .header("www-authenticate", `Bearer resource_metadata="${baseUrl(ctx)}/.well-known/oauth-protected-resource/mcp"`)
    .send({ error: "invalid_token", error_description: "Anmeldung erforderlich." });
}

/** Make a key for a person. Returns the key itself, which is not kept and cannot be shown again. */
export async function createConnectorKey(ctx: AppContext, userId: string, name: string): Promise<string> {
  const key = `rpk_${newToken()}`;
  await ctx.db.insert(connectorKeys).values({ userId, name, tokenHash: hashToken(key) });
  return key;
}

export function oauthRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db } = ctx;

  // Forms and token requests come form-encoded.
  if (!app.hasContentTypeParser("application/x-www-form-urlencoded")) {
    app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 16 * 1024 }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    });
  }

  const resourceMetadata = async () => ({
    resource: `${baseUrl(ctx)}/mcp`,
    authorization_servers: [baseUrl(ctx)],
    bearer_methods_supported: ["header"],
    resource_name: "Reiseplaner (nur lesend)",
  });
  app.get("/.well-known/oauth-protected-resource", resourceMetadata);
  app.get("/.well-known/oauth-protected-resource/mcp", resourceMetadata);

  const serverMetadata = async () => ({
    issuer: baseUrl(ctx),
    authorization_endpoint: `${baseUrl(ctx)}/oauth/authorize`,
    token_endpoint: `${baseUrl(ctx)}/oauth/token`,
    registration_endpoint: `${baseUrl(ctx)}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: ["lesen"],
  });
  app.get("/.well-known/oauth-authorization-server", serverMetadata);
  app.get("/.well-known/oauth-authorization-server/mcp", serverMetadata);

  /** Dynamic client registration. Only the redirect addresses of the known assistants are accepted. */
  app.post("/oauth/register", strict, async (req, reply) => {
    const body = (req.body ?? {}) as { redirect_uris?: unknown; client_name?: unknown; token_endpoint_auth_method?: unknown };
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === "string") : [];
    if (!uris.length) return oauthError(reply, 400, "invalid_redirect_uri", "redirect_uris fehlt.");
    const allowed = allowedRedirects(ctx);
    if (uris.some((u) => !allowed.includes(u))) return oauthError(reply, 400, "invalid_redirect_uri", "Diese Rücksprungadresse ist nicht zugelassen.");
    const method = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none";
    if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) return oauthError(reply, 400, "invalid_client_metadata", "Unbekannte Anmeldeart.");
    const clientId = randomUUID();
    const secret = method === "none" ? null : newToken();
    const name = typeof body.client_name === "string" ? body.client_name.slice(0, 120) : null;
    await db.insert(oauthClients).values({ id: clientId, secretHash: secret ? hashToken(secret) : null, name, redirectUris: uris });
    return reply.code(201).header("cache-control", "no-store").send({
      client_id: clientId,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name ?? undefined,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
    });
  });

  type AuthParams = { client_id?: string; redirect_uri?: string; state?: string; code_challenge?: string; code_challenge_method?: string; response_type?: string; scope?: string; resource?: string };

  /** Checks what can be checked before anyone is asked for their key. */
  async function checkRequest(p: AuthParams): Promise<{ ok: true; client: typeof oauthClients.$inferSelect; redirectUri: string } | { ok: false; message: string }> {
    if (!p.client_id) return { ok: false, message: "Es fehlt die Kennung des anfragenden Programms." };
    const [client] = await db.select().from(oauthClients).where(eq(oauthClients.id, p.client_id)).limit(1);
    if (!client) return { ok: false, message: "Dieses Programm ist nicht angemeldet. Bitte den Connector neu verbinden." };
    const redirectUri = p.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : "");
    if (!client.redirectUris.includes(redirectUri)) return { ok: false, message: "Die Rücksprungadresse passt nicht zu diesem Programm." };
    if (p.response_type !== "code") return { ok: false, message: "Nur response_type=code wird unterstützt." };
    if (!p.code_challenge || p.code_challenge_method !== "S256") return { ok: false, message: "PKCE mit S256 ist erforderlich." };
    return { ok: true, client, redirectUri };
  }

  // After the form, the browser is sent on to the assistant; the page may send it nowhere else.
  const formTargets = ["'self'", ...new Set(allowedRedirects(ctx).map((u) => new URL(u).origin))].join(" ");
  const page = (reply: FastifyReply, status: number, html: string) =>
    reply
      .code(status)
      .header("cache-control", "no-store")
      .header("referrer-policy", "no-referrer")
      .header("x-frame-options", "DENY")
      .header("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; form-action ${formTargets}; frame-ancestors 'none'`)
      .type("text/html; charset=utf-8")
      .send(html);

  app.get("/oauth/authorize", async (req, reply) => {
    const p = req.query as AuthParams;
    const check = await checkRequest(p);
    if (!check.ok) return page(reply, 400, authPage({ error: check.message }));
    return page(reply, 200, authPage({ params: p, clientName: check.client.name }));
  });

  app.post("/oauth/authorize", strict, async (req, reply) => {
    const p = (req.body ?? {}) as AuthParams & { key?: string };
    const check = await checkRequest(p);
    if (!check.ok) return page(reply, 400, authPage({ error: check.message }));
    const key = (p.key ?? "").trim();
    const [row] = key ? await db.select().from(connectorKeys).where(and(eq(connectorKeys.tokenHash, hashToken(key)), isNull(connectorKeys.revokedAt))).limit(1) : [];
    if (!row) return page(reply, 401, authPage({ params: p, clientName: check.client.name, error: "Dieser Schlüssel ist nicht gültig." }));
    const code = newToken();
    await db.insert(oauthTokens).values({ tokenHash: hashToken(code), kind: "code", clientId: check.client.id, keyId: row.id, codeChallenge: p.code_challenge!, redirectUri: check.redirectUri, expiresAt: new Date(Date.now() + CODE_TTL) });
    const target = new URL(check.redirectUri);
    target.searchParams.set("code", code);
    if (p.state) target.searchParams.set("state", p.state);
    return reply.header("cache-control", "no-store").redirect(target.toString(), 302);
  });

  /** The client authenticates itself as it registered: with nothing (PKCE alone), or with its secret. */
  function clientCredentials(req: FastifyRequest, body: Record<string, string | undefined>): { id?: string; secret?: string } {
    const basic = req.headers.authorization;
    if (basic?.startsWith("Basic ")) {
      const [id, secret] = Buffer.from(basic.slice(6), "base64").toString("utf8").split(":");
      return { id: id ? decodeURIComponent(id) : undefined, secret: secret ? decodeURIComponent(secret) : undefined };
    }
    return { id: body.client_id, secret: body.client_secret };
  }

  async function issue(clientId: string, keyId: string, refresh: string | null) {
    const access = newToken();
    await db.insert(oauthTokens).values({ tokenHash: hashToken(access), kind: "access", clientId, keyId, expiresAt: new Date(Date.now() + ACCESS_TTL) });
    let refreshToken = refresh;
    if (!refreshToken) {
      refreshToken = newToken();
      await db.insert(oauthTokens).values({ tokenHash: hashToken(refreshToken), kind: "refresh", clientId, keyId, expiresAt: new Date(Date.now() + REFRESH_TTL) });
    }
    return { access_token: access, token_type: "Bearer", expires_in: Math.floor(ACCESS_TTL / 1000), refresh_token: refreshToken, scope: "lesen" };
  }

  app.post("/oauth/token", strict, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const cred = clientCredentials(req, body);
    if (!cred.id) return oauthError(reply, 401, "invalid_client", "client_id fehlt.");
    const [client] = await db.select().from(oauthClients).where(eq(oauthClients.id, cred.id)).limit(1);
    if (!client) return oauthError(reply, 401, "invalid_client", "Unbekanntes Programm.");
    if (client.secretHash && !(cred.secret && safeEqual(hashToken(cred.secret), client.secretHash))) return oauthError(reply, 401, "invalid_client", "Falsches Client-Geheimnis.");

    if (body.grant_type === "authorization_code") {
      if (!body.code || !body.code_verifier) return oauthError(reply, 400, "invalid_request", "code und code_verifier sind erforderlich.");
      // Taking the code and marking it used is one statement, so a code works exactly once.
      const [code] = await db
        .update(oauthTokens)
        .set({ usedAt: new Date() })
        .where(and(eq(oauthTokens.tokenHash, hashToken(body.code)), eq(oauthTokens.kind, "code"), eq(oauthTokens.clientId, client.id), isNull(oauthTokens.usedAt), gt(oauthTokens.expiresAt, new Date())))
        .returning();
      if (!code) return oauthError(reply, 400, "invalid_grant", "Der Code ist ungültig oder abgelaufen.");
      if (body.redirect_uri && body.redirect_uri !== code.redirectUri) return oauthError(reply, 400, "invalid_grant", "Die Rücksprungadresse passt nicht.");
      const challenge = createHash("sha256").update(body.code_verifier).digest("base64url");
      if (!code.codeChallenge || !safeEqual(challenge, code.codeChallenge)) return oauthError(reply, 400, "invalid_grant", "PKCE-Prüfung fehlgeschlagen.");
      const [key] = await db.select().from(connectorKeys).where(and(eq(connectorKeys.id, code.keyId), isNull(connectorKeys.revokedAt))).limit(1);
      if (!key) return oauthError(reply, 400, "invalid_grant", "Der Schlüssel wurde zurückgezogen.");
      return reply.header("cache-control", "no-store").send(await issue(client.id, key.id, null));
    }

    if (body.grant_type === "refresh_token") {
      if (!body.refresh_token) return oauthError(reply, 400, "invalid_request", "refresh_token fehlt.");
      const [row] = await db
        .select({ keyId: oauthTokens.keyId })
        .from(oauthTokens)
        .innerJoin(connectorKeys, eq(connectorKeys.id, oauthTokens.keyId))
        .where(and(eq(oauthTokens.tokenHash, hashToken(body.refresh_token)), eq(oauthTokens.kind, "refresh"), eq(oauthTokens.clientId, client.id), gt(oauthTokens.expiresAt, new Date()), isNull(connectorKeys.revokedAt)))
        .limit(1);
      if (!row) return oauthError(reply, 400, "invalid_grant", "Der Refresh-Token ist ungültig.");
      // The refresh token stays the same: a lost answer must not cut off the morning briefing.
      return reply.header("cache-control", "no-store").send(await issue(client.id, row.keyId, body.refresh_token));
    }

    return oauthError(reply, 400, "unsupported_grant_type", "Nur authorization_code und refresh_token.");
  });
}

function authPage(opts: { params?: Record<string, string | undefined>; clientName?: string | null; error?: string }): string {
  const hidden = opts.params
    ? ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "response_type", "scope", "resource"]
        .filter((k) => opts.params![k] !== undefined)
        .map((k) => `<input type="hidden" name="${k}" value="${esc(opts.params![k]!)}">`)
        .join("\n")
    : "";
  const who = opts.clientName ? esc(opts.clientName) : "Ein Assistent";
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Reiseplaner verbinden</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font: 17px/1.5 -apple-system, system-ui, sans-serif; background: #f4f1ea; color: #1d2a26; }
  main { max-width: 26rem; margin: 0 auto; padding: 3rem 1.25rem; }
  h1 { font-size: 1.5rem; line-height: 1.2; margin: 0 0 .75rem; }
  label { display: block; font-weight: 600; margin: 1.25rem 0 .4rem; }
  input[type=password] { box-sizing: border-box; width: 100%; padding: .7rem .8rem; border-radius: 10px; border: 1px solid #9aa9a3; font: inherit; }
  button { margin-top: 1.25rem; width: 100%; padding: .85rem 1rem; border: 0; border-radius: 14px; background: #1f6f5c; color: #fff; font: inherit; font-weight: 600; }
  .error { color: #b3261e; font-weight: 600; }
  .hint { font-size: .9rem; opacity: .75; }
  @media (prefers-color-scheme: dark) { body { background: #14201c; color: #e7efe9; } button { background: #2c8b74; } .error { color: #ff8a80; } }
</style>
</head>
<body>
<main>
<h1>Reiseplaner verbinden</h1>
${opts.error ? `<p class="error">${esc(opts.error)}</p>` : ""}
${
  opts.params
    ? `<p>${who} möchte deine Reisen <strong>nur lesen</strong>: Neuigkeiten, Reisen, offene To-dos und Fristen. Ändern, abstimmen, einladen oder löschen kann er nichts.</p>
<form method="post" action="/oauth/authorize">
${hidden}
<label for="key">Connector-Schlüssel</label>
<input id="key" name="key" type="password" autocomplete="off" required autofocus>
<button type="submit">Verbinden</button>
</form>
<p class="hint">Den Schlüssel erzeugt man auf dem Server mit <code>connector-key</code>. Er lässt sich jederzeit zurückziehen.</p>`
    : ""
}
</main>
</body>
</html>`;
}
