import { Hono } from "hono";
import { createAtlasClient } from "../db/atlasClient.js";
import { authMiddleware, requireRole } from "../middleware/auth.js";

// Port du domaine "member" (Express: routes/memberRoute.js + controllers/memberController.js pour la partie
// publique, routes/admin/members.js + controllers/admin/memberController.js pour l'admin).
// Collection Mongo : HYPOTHESE "members" (nom par defaut mongoose pour mongoose.model("Member", ...),
// models/Member.js non lu car hors perimetre explicite -> deduit par convention mongoose, a confirmer).
const COLLECTION = "members";

const memberRouter = new Hono();

function getDb(c) {
  return createAtlasClient({
    apiKey: c.env.ATLAS_API_KEY,
    appId: c.env.ATLAS_APP_ID,
    dataSource: c.env.ATLAS_DATA_SOURCE,
    database: c.env.ATLAS_DATABASE,
  });
}

// --- Public : POST /api/member (saveMember) ---
memberRouter.post("/", async (c) => {
  try {
    const db = getDb(c);
    const body = await c.req.json().catch(() => ({}));
    const {
      fullName,
      email,
      phone,
      countryCity,
      otherCountry,
      dob,
      gender,
      otherGender,
      role,
      availability,
      interests,
      otherInterest,
      motivation,
      consent,
    } = body;

    if (!consent) {
      return c.json({ result: "error", error: "Consentement requis." }, 400);
    }

    const now = new Date().toISOString();
    const document = {
      fullName,
      email,
      phone,
      countryCity,
      otherCountry,
      dob,
      gender,
      otherGender,
      role,
      availability,
      interests,
      otherInterest,
      motivation,
      consent,
      createdAt: now,
      updatedAt: now,
    };

    await db.insertOne(COLLECTION, document);
    return c.json({ result: "success", message: "Membre enregistré avec succès" });
  } catch (error) {
    console.error(error);
    return c.json({ result: "error", error: error.message }, 500);
  }
});

// --- Admin : routes/admin/members.js (authMiddleware + roleMiddleware('ADMIN')) ---
const adminMember = new Hono();
adminMember.use("*", authMiddleware());
adminMember.use("*", requireRole("ADMIN"));

adminMember.get("/", async (c) => {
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
    console.error(err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

adminMember.patch("/:id/approve", async (c) => {
  try {
    const db = getDb(c);
    const id = c.req.param("id");
    const user = c.get("user");

    await db.updateOne(
      COLLECTION,
      { _id: { $oid: id } },
      {
        $set: {
          status: "approved",
          handledBy: user?.id || user?.sub || null,
          handledAt: new Date().toISOString(),
        },
      }
    );
    const updated = await db.findOne(COLLECTION, { _id: { $oid: id } });
    return c.json({ ok: true, member: updated });
  } catch (err) {
    console.error(err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

adminMember.delete("/:id", async (c) => {
  try {
    const db = getDb(c);
    const id = c.req.param("id");
    await db.deleteOne(COLLECTION, { _id: { $oid: id } });
    return c.json({ ok: true });
  } catch (err) {
    console.error(err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

memberRouter.route("/admin", adminMember);

export { memberRouter, adminMember };
