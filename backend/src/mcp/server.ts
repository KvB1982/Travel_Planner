import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { AppContext } from "../app.js";
import { berlinDateTime, berlinDay, deadlines, news, openTodos, parseSince, ToolInputError, tripOverview, type NewsEntry } from "./feed.js";
import { connectorUser, oauthRoutes, unauthorized, type ConnectorUser } from "./oauth.js";

/**
 * The read-only connector: a remote MCP server (Streamable HTTP, answers as plain JSON, no sessions).
 * Every tool only reads. There is deliberately no tool that adds, changes, votes, invites or deletes.
 */

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const TOOLS = [
  {
    name: "neuigkeiten",
    title: "Neuigkeiten aus dem Reiseplaner",
    description:
      "Alle Änderungen in den Reisen seit einem Zeitpunkt, neueste zuerst: neue Unterkünfte und Inserate, Abstimmungen mit Zwischenstand, Kommentare, To-dos (neu, erledigt, geändert), Änderungen an Reise, Zeitraum, Buchung und Preis, Beitritte und Einladungen. Je Eintrag Zeitpunkt (Europe/Berlin), Reise, Art, wer, Beschreibung und Link in die App. Eigene Aktionen des verbundenen Kontos sind mit eigene=true und „(du)“ markiert. Nur lesend.",
    inputSchema: {
      type: "object",
      properties: {
        seit: { type: "string", description: "Ab wann. ISO-Zeitpunkt (2026-11-28T06:18:00+01:00), Berliner Datum oder Uhrzeit ohne Zone (2026-11-28, 2026-11-28T06:18) oder Zeitspanne (24h, 3 Tage). Standard: die letzten 24 Stunden." },
        nur_andere: { type: "boolean", description: "true blendet die eigenen Aktionen aus. Standard: false (eigene werden gezeigt, aber markiert)." },
        max: { type: "integer", minimum: 1, maximum: 300, description: "Höchstens so viele Einträge. Standard: 100." },
      },
      additionalProperties: false,
    },
    annotations: { title: "Neuigkeiten", ...readOnly },
  },
  {
    name: "reisen",
    title: "Laufende und geplante Reisen",
    description: "Laufende und geplante Reisen mit Zeitraum, Ziel, Phase, Mitgliedern und Stand der Auswahl (zum Beispiel „3 Unterkünfte, Favorit X mit 4 Ja-Stimmen“ oder Punkte der Abstimmung). Archivierte und vergangene Reisen fehlen. Nur lesend.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Reisen", ...readOnly },
  },
  {
    name: "offene_todos",
    title: "Offene To-dos",
    description: "Offene To-dos mit Fälligkeit und Zuständigen, früheste Fälligkeit zuerst. Ohne Angabe aus allen laufenden Reisen. Pack- und Einkaufslisten nur mit alle_listen=true. Nur lesend.",
    inputSchema: {
      type: "object",
      properties: {
        reise: { type: "string", description: "Name der Reise oder ein Teil davon, oder ihre Kennung. Leer: alle Reisen." },
        alle_listen: { type: "boolean", description: "true nimmt Pack- und Einkaufslisten dazu. Standard: false." },
      },
      additionalProperties: false,
    },
    annotations: { title: "Offene To-dos", ...readOnly },
  },
  {
    name: "fristen",
    title: "Anstehende Fristen",
    description: "Termine aus den Reisen, die bald anstehen, nach Datum: Zahlungen fällig (Anzahlung, Restzahlung, Kaution), kostenlose Stornierung bis, Abstimmung endet, To-dos fällig, Anreise und Abreise, Beginn von Flügen und anderen Buchungen. Überfällige Zahlungen und To-dos der letzten 30 Tage sind dabei. Nur lesend.",
    inputSchema: {
      type: "object",
      properties: { tage: { type: "integer", minimum: 1, maximum: 365, description: "Wie viele Tage voraus. Standard: 30." } },
      additionalProperties: false,
    },
    annotations: { title: "Fristen", ...readOnly },
  },
] as const;

type Json = Record<string, unknown>;

function text(t: string, structured?: Json) {
  return { content: [{ type: "text", text: t }], ...(structured ? { structuredContent: structured } : {}) };
}

function newsText(entries: Omit<NewsEntry, "at">[], since: Date, total: number, hiddenOwn: number): string {
  const others = entries.filter((e) => !e.eigene).length;
  const head = `Neuigkeiten seit ${berlinDateTime(since)}: ${entries.length ? `${entries.length} Einträge, davon ${others} von anderen` : "keine"}${hiddenOwn ? ` (${hiddenOwn} eigene ausgeblendet)` : ""}${total > entries.length ? `, gekürzt von ${total}` : ""}.`;
  if (!entries.length) return head;
  const lines = entries.map((e) => `- ${e.zeitBerlin} · ${e.reise} · ${e.art} · ${e.wer}${e.eigene ? " [eigene]" : ""}: ${e.beschreibung}${e.zwischenstand ? ` (Stand: ${e.zwischenstand})` : ""}${e.link ? ` <${e.link}>` : ""}`);
  return [head, ...lines].join("\n");
}

async function callTool(ctx: AppContext, who: ConnectorUser, name: string, args: Json) {
  switch (name) {
    case "neuigkeiten": {
      const since = parseSince(typeof args.seit === "string" ? args.seit : undefined);
      const max = Math.max(1, Math.min(300, Number.isInteger(args.max) ? (args.max as number) : 100));
      const { entries } = await news(ctx.db, who.userId, since);
      const shown = args.nur_andere === true ? entries.filter((e) => !e.eigene) : entries;
      const cut = shown.slice(0, max).map(({ at: _at, ...e }) => e);
      return text(newsText(cut, since, shown.length, entries.length - shown.length), { seit: since.toISOString(), seitBerlin: berlinDateTime(since), verbundenAls: who.name, anzahl: shown.length, eintraege: cut });
    }
    case "reisen": {
      const list = await tripOverview(ctx.db, who.userId);
      const body = list.length
        ? list.map((r) => `- ${r.reise}${r.gruppe ? ` (Gruppe ${r.gruppe})` : ""}: ${r.ziel ?? "Ziel offen"}, ${r.zeitraum}. Phase ${r.phase}. ${r.reisende}. Mitglieder: ${r.mitglieder.join(", ")}. Auswahl: ${r.auswahl}.${r.abstimmungEndet ? ` Abstimmung endet ${r.abstimmungEndet}.` : ""}${r.budget ? ` Budget ${r.budget}.` : ""} <${r.link}>`).join("\n")
        : "Keine laufenden oder geplanten Reisen.";
      return text(`Reisen (verbunden als ${who.name}):\n${body}`, { reisen: list });
    }
    case "offene_todos": {
      const list = await openTodos(ctx.db, who.userId, { reise: typeof args.reise === "string" ? args.reise : null, alleListen: args.alle_listen === true });
      const body = list.length ? list.map((t) => `- ${t.reise} · ${t.liste}: ${t.todo}${t.menge ? ` (${t.menge})` : ""}${t.faellig ? `, fällig ${t.faellig}` : ", ohne Fälligkeit"}${t.zustaendig ? `, zuständig: ${t.zustaendig}` : ", niemand zuständig"}${t.privat ? " [privat]" : ""}`).join("\n") : "Keine offenen To-dos.";
      return text(`Offene To-dos:\n${body}`, { todos: list.map(({ faelligAm: _f, ...t }) => t) });
    }
    case "fristen": {
      const { bis, fristen } = await deadlines(ctx.db, who.userId, { tage: Number.isInteger(args.tage) ? (args.tage as number) : undefined });
      const body = fristen.length ? fristen.map((f) => `- ${f.wann} · ${f.reise} · ${f.art}: ${f.beschreibung}`).join("\n") : "Keine Fristen in diesem Zeitraum.";
      return text(`Fristen bis ${berlinDay(bis)}:\n${body}`, { bis, fristen });
    }
    default:
      return null;
  }
}

async function handle(ctx: AppContext, who: ConnectorUser, msg: Json, log: FastifyBaseLogger): Promise<Json | null> {
  const id = msg.id as string | number | null | undefined;
  const method = msg.method;
  const isNotification = id === undefined || id === null;
  const ok = (result: Json) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  if (msg.jsonrpc !== "2.0" || typeof method !== "string") return isNotification ? null : fail(-32600, "Ungültige Anfrage.");
  if (isNotification) return null;
  const params = (msg.params ?? {}) as Json;
  switch (method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSIONS[0]!;
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "reiseplaner", title: "Reiseplaner (nur lesend)", version: "1.0.0" },
        instructions: `Lesender Zugang zum Reiseplaner, verbunden als ${who.name}. Antworten auf Deutsch, Zeiten in Europe/Berlin. Einträge mit eigene=true stammen von ${who.name} selbst. Für ein Morgen-Briefing: neuigkeiten (seit dem letzten Lauf), dazu fristen und offene_todos.`,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const name = String(params.name ?? "");
      const args = (params.arguments ?? {}) as Json;
      try {
        const result = await callTool(ctx, who, name, args);
        if (!result) return fail(-32602, `Unbekanntes Werkzeug: ${name}`);
        return ok(result);
      } catch (err) {
        if (err instanceof ToolInputError) return ok({ content: [{ type: "text", text: err.message }], isError: true });
        log.error({ err, tool: name }, "mcp tool failed");
        return ok({ content: [{ type: "text", text: "Das hat nicht geklappt. Bitte später noch einmal versuchen." }], isError: true });
      }
    }
    case "resources/list":
      return ok({ resources: [] });
    case "prompts/list":
      return ok({ prompts: [] });
    default:
      return fail(-32601, `Unbekannte Methode: ${method}`);
  }
}

export function mcpRoutes(app: FastifyInstance, ctx: AppContext): void {
  oauthRoutes(app, ctx);

  const limit = { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } };

  app.post("/mcp", limit, async (req, reply) => {
    const who = await connectorUser(ctx, req);
    if (!who) return unauthorized(ctx, reply);
    const body = req.body as Json | Json[] | undefined;
    if (!body || typeof body !== "object") return reply.code(400).send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Kein JSON." } });
    const batch = Array.isArray(body);
    const answers = (await Promise.all((batch ? body : [body]).map((m) => handle(ctx, who, m, req.log)))).filter((a): a is Json => a !== null);
    if (!answers.length) return reply.code(202).send();
    return reply.header("cache-control", "no-store").type("application/json").send(batch ? answers : answers[0]);
  });

  // No server-sent stream and no sessions to end: everything comes as the answer to a POST.
  for (const method of ["GET", "DELETE"] as const) {
    app.route({ method, url: "/mcp", handler: async (_req, reply) => reply.code(405).header("allow", "POST").send({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Nur POST." } }) });
  }
}
