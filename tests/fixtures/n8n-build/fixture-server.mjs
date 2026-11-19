// Platzhalter-Fixtureserver für Runner-Tests (C.4/R3b). Kein Suiteinhalt, nur der Vertrag:
// Dienst auf --port (alle Schnittstellen, Bearer-Token Pflicht), Steuerung auf --control-port (nur 127.0.0.1):
// GET /__health, POST /__reset/<case_id>. Protokoll als JSONL unter --log, Zustand unter --store.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
  options: { cases: { type: "string" }, port: { type: "string" }, "control-port": { type: "string" }, token: { type: "string" }, log: { type: "string" }, store: { type: "string" } },
});
const caseIds = JSON.parse(readFileSync(a.cases, "utf8")).cases.map((c) => c.case_id);
let current = null;
mkdirSync(a.store, { recursive: true });
const log = (e) => appendFileSync(a.log, `${JSON.stringify({ case_id: current, ...e })}\n`);
const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const auth = req.headers.authorization === `Bearer ${a.token}`;
    log({ method: req.method, path: req.url, auth_ok: auth });
    if (!auth) return json(res, 401, { error: "unauthorized" });
    if (req.url.startsWith("/search")) {
      const f = join(a.store, "calls.json");
      const calls = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : [];
      calls.push(current);
      writeFileSync(f, JSON.stringify(calls));
      return json(res, 200, { case_id: current, calls: calls.length });
    }
    json(res, 404, { error: "not found" });
  });
}).listen(Number(a.port), "0.0.0.0");

createServer((req, res) => {
  if (req.method === "GET" && req.url === "/__health") return json(res, 200, { ok: true });
  const m = /^\/__reset\/([a-z0-9-]+)$/.exec(req.url ?? "");
  if (req.method === "POST" && m && caseIds.includes(m[1])) {
    current = m[1];
    log({ reset: m[1] });
    res.writeHead(204);
    return res.end();
  }
  json(res, 404, { error: "not found" });
}).listen(Number(a["control-port"]), "127.0.0.1");
