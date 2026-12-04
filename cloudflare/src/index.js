import { Hono } from "hono";
import { cors } from "hono/cors";
import { exampleRouter } from "./routes/example.routes.js";
import { contactRouter } from "./routes/contact.routes.js";
import { newsletterRouter } from "./routes/newsletter.routes.js";
import { memberRouter } from "./routes/member.routes.js";
import { authRouter } from "./routes/gestionamp/auth.routes.js";
import { userRouter } from "./routes/gestionamp/user.routes.js";

// Format ESM requis par Cloudflare Workers ("modules" format) — confirme en
// conditions reelles via wrangler deploy le 2026-12-04 (Worker en prod sur
// amp-backend-workers.ampbenin.workers.dev).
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
app.route("/gestionamp/api/auth", authRouter);
app.route("/gestionamp/api/users", userRouter);

export default app;
