import { Hono } from "hono";
import { createAtlasClient } from "../db/atlasClient.js";
import { authMiddleware, requireRole } from "../middleware/auth.js";

// Port du domaine "contact" (Express: routes/contactRoute.js + controllers/contactController.js
// pour la partie publique, routes/admin/contact.js + controllers/admin/contactController.js pour l'admin).
// Collection Mongo : HYPOTHESE "contactforms" (nom par defaut mongoose pour mongoose.model("ContactForm", ...),
// vérifié dans models/ContactForm.js, pas de nom de collection explicite dans le schema -> pluriel minuscule du
// nom du modele). A confirmer si une collection differente existe reellement sur Atlas.
const COLLECTION = "contactforms";

const contactRouter = new Hono();

function getDb(c) {
  return createAtlasClient({
    apiKey: c.env.ATLAS_API_KEY,
    appId: c.env.ATLAS_APP_ID,
    dataSource: c.env.ATLAS_DATA_SOURCE,
    database: c.env.ATLAS_DATABASE,
  });
}

// --- Public : POST /api/contact (submitContactForm) ---
contactRouter.post("/", async (c) => {
  try {
    const db = getDb(c);
    const body = await c.req.json().catch(() => ({}));

    const now = new Date().toISOString();
    const document = {
      name: body.name,
      email: body.email,
      location: body.location,
      whatsapp: body.whatsapp,
      destination: body.destination,
      institution: body.institution,
      message: body.message,
      handled: false,
      handledBy: null,
      handledAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await db.insertOne(COLLECTION, document);
    return c.json({ success: true, message: "Votre message a été envoyé avec succès !" }, 201);
  } catch (error) {
    console.error(error);
    return c.json({ success: false, message: "Erreur serveur, veuillez réessayer plus tard." }, 500);
  }
});

// --- Admin : routes/admin/contact.js (authMiddleware + roleMiddleware('ADMIN')) ---
const adminContact = new Hono();
adminContact.use("*", authMiddleware());
adminContact.use("*", requireRole("ADMIN"));

adminContact.get("/", async (c) => {
  try {
    const db = getDb(c);
    const page = Number(c.req.query("page") || 1);
    const limit = Number(c.req.query("limit") || 25);
    const skip = (page - 1) * limit;

    const items = await db.find(
      COLLECTION,
      {},
      { sort: { createdAt: -1 }, skip, limit }
    );
    const all = await db.find(COLLECTION, {});
    const total = all.length;

    return c.json({ items, total, page, limit });
  } catch (err) {
    console.error("ERREUR getAll contacts :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

adminContact.patch("/:id/handled", async (c) => {
  try {
    const db = getDb(c);
    const id = c.req.param("id");
    const user = c.get("user");

    await db.updateOne(
      COLLECTION,
      { _id: { $oid: id } },
      {
        $set: {
          handled: true,
          handledBy: user?.id || user?.sub || null,
          handledAt: new Date().toISOString(),
        },
      }
    );
    return c.json({ ok: true });
  } catch (err) {
    console.error("ERREUR markHandled contact :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

adminContact.delete("/:id", async (c) => {
  try {
    const db = getDb(c);
    const id = c.req.param("id");
    await db.deleteOne(COLLECTION, { _id: { $oid: id } });
    return c.json({ ok: true });
  } catch (err) {
    console.error("ERREUR delete contact :", err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

contactRouter.route("/admin", adminContact);

export { contactRouter, adminContact };
