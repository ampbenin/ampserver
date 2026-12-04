import { Hono } from "hono";
import { createAtlasClient } from "../db/atlasClient.js";

// Port du domaine "newsletter" (Express: routes/newsletterRoute.js + controllers/newsletterController.js,
// subscribeNewsletter). Pas de routes admin newsletter fournies dans le perimetre.
// Collection Mongo : HYPOTHESE "newsletters" (nom par defaut mongoose pour mongoose.model("Newsletter", ...),
// a confirmer dans models/Newsletter.js non lu, hors perimetre explicite -> deduit par convention mongoose).
const COLLECTION = "newsletters";

const newsletterRouter = new Hono();

function getDb(c) {
  return createAtlasClient({
    apiKey: c.env.ATLAS_API_KEY,
    appId: c.env.ATLAS_APP_ID,
    dataSource: c.env.ATLAS_DATA_SOURCE,
    database: c.env.ATLAS_DATABASE,
  });
}

// POST /api/newsletter (subscribeNewsletter)
newsletterRouter.post("/", async (c) => {
  try {
    const db = getDb(c);
    const body = await c.req.json().catch(() => ({}));
    const { fullname, email, alert_type } = body;

    if (!fullname || !email) {
      return c.json({ message: "Nom et email sont requis" }, 400);
    }

    const existing = await db.findOne(COLLECTION, { email });
    if (existing) {
      return c.json({ message: "Email déjà inscrit" }, 409);
    }

    const now = new Date().toISOString();
    const document = { fullname, email, alert_type, createdAt: now, updatedAt: now };
    const result = await db.insertOne(COLLECTION, document);

    return c.json(
      { message: "Inscription réussie !", data: { ...document, _id: result?.insertedId } },
      201
    );
  } catch (error) {
    console.error("Erreur newsletter :", error);
    return c.json({ message: error.message || "Erreur serveur" }, 500);
  }
});

export { newsletterRouter };
