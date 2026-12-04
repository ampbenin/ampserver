import { Hono } from "hono";
import { cors } from "hono/cors";
import { exampleRouter } from "./routes/example.routes.js";
import { contactRouter } from "./routes/contact.routes.js";
import { newsletterRouter } from "./routes/newsletter.routes.js";
import { memberRouter } from "./routes/member.routes.js";
import { authRouter } from "./routes/gestionamp/auth.routes.js";
import { userRouter } from "./routes/gestionamp/user.routes.js";
import { coordinationRouter } from "./routes/gestionamp/coordination.routes.js";
import { institutionRouter } from "./routes/gestionamp/institution.routes.js";
import { activityRouter } from "./routes/gestionamp/activity.routes.js";
import { financeRouter } from "./routes/gestionamp/finance.routes.js";
import { reportRouter } from "./routes/gestionamp/report.routes.js";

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
app.route("/gestionamp/api/coordinations", coordinationRouter);
app.route("/gestionamp/api/institutions", institutionRouter);
app.route("/gestionamp/api/activities", activityRouter);
app.route("/gestionamp/api/finances", financeRouter);
app.route("/gestionamp/api/reports", reportRouter);

export default app;
