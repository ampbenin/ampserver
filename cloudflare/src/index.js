import { Hono } from "hono";
import { cors } from "hono/cors";
import { exampleRouter } from "./routes/example.routes.js";
import { contactRouter } from "./routes/contact.routes.js";
import { newsletterRouter } from "./routes/newsletter.routes.js";
import { memberRouter } from "./routes/member.routes.js";

// Format ESM requis par Cloudflare Workers ("modules" format) — l'export
// CommonJS (`module.exports = app`) de la version précédente échouait
// réellement au bundling esbuild ("Could not resolve 'hono'"), erreur
// obtenue via `wrangler dev` le 2026-12-04. Ce correctif passe ce fichier et
// ses imports locaux en ESM, conformément à la doc officielle Hono pour
// Workers — PAS ENCORE revérifié via `wrangler dev` en conditions réelles
// (bloqué par un échec d'installation du binaire workerd-windows-64, lié à
// une instabilité réseau locale, pas au code) : à confirmer dès que possible.
const app = new Hono();

// Equivalent du `cors()` Express
app.use("*", cors());

app.get("/health", (c) => c.json({ status: "ok" }));

// Montage des routers par prefixe : un fichier router par domaine fonctionnel.
// Pour porter une vraie route Express, creer src/routes/<domaine>.routes.js
// sur le modele de example.routes.js (export ESM) puis la monter ici.
app.route("/api/example", exampleRouter);
app.route("/api/contact", contactRouter);
app.route("/api/newsletter", newsletterRouter);
app.route("/api/member", memberRouter);

export default app;
