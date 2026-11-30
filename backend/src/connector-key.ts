/**
 * Keys for the read-only connector, run in the API container:
 *
 *   docker compose exec api node dist/connector-key.js neu Kristian
 *   docker compose exec api node dist/connector-key.js liste
 *   docker compose exec api node dist/connector-key.js zurueckziehen <Kennung>
 *
 * "neu" prints the key once. It reads that person's trips, nothing more, and only reads.
 * Withdrawing a key ends every connection made with it at once.
 */
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { hashToken, newToken } from "./auth/tokens.js";
import { connect } from "./db/client.js";
import { connectorKeys, users } from "./db/schema.js";

const [command, ...rest] = process.argv.slice(2);
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL fehlt.");
  process.exit(1);
}
const { db, close } = await connect(url);

try {
  if (command === "neu") {
    const who = rest.join(" ").trim();
    const found = await db.select({ id: users.id, name: users.name }).from(users).where(sql`lower(${users.name}) = ${who.toLowerCase()}`);
    if (found.length !== 1) {
      const all = await db.select({ name: users.name }).from(users).orderBy(asc(users.name));
      throw new Error(found.length ? `Mehrere Konten heißen „${who}“.` : `Kein Konto „${who}“. Vorhanden: ${all.map((u) => u.name).join(", ")}`);
    }
    const key = `rpk_${newToken()}`;
    const [row] = await db.insert(connectorKeys).values({ userId: found[0]!.id, name: `Connector für ${found[0]!.name}`, tokenHash: hashToken(key) }).returning({ id: connectorKeys.id });
    console.log(`Neuer Connector-Schlüssel für ${found[0]!.name} (Kennung ${row!.id}).`);
    console.log("Er wird nur dieses eine Mal angezeigt:\n");
    console.log(key);
  } else if (command === "liste") {
    const rows = await db
      .select({ id: connectorKeys.id, name: users.name, createdAt: connectorKeys.createdAt, lastUsedAt: connectorKeys.lastUsedAt, revokedAt: connectorKeys.revokedAt })
      .from(connectorKeys)
      .innerJoin(users, eq(users.id, connectorKeys.userId))
      .orderBy(asc(connectorKeys.createdAt));
    if (!rows.length) console.log("Keine Schlüssel.");
    for (const r of rows) console.log(`${r.id}  ${r.name}  erstellt ${r.createdAt.toISOString()}  zuletzt ${r.lastUsedAt?.toISOString() ?? "nie"}${r.revokedAt ? "  ZURÜCKGEZOGEN" : ""}`);
  } else if (command === "zurueckziehen") {
    const id = rest[0] ?? "";
    const done = await db.update(connectorKeys).set({ revokedAt: new Date() }).where(and(eq(connectorKeys.id, id), isNull(connectorKeys.revokedAt))).returning({ id: connectorKeys.id });
    console.log(done.length ? "Zurückgezogen. Verbindungen mit diesem Schlüssel enden sofort." : "Kein aktiver Schlüssel mit dieser Kennung.");
  } else {
    console.log("Aufruf: connector-key.js neu <Name> | liste | zurueckziehen <Kennung>");
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await close();
}
