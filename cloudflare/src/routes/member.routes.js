import { Hono } from "hono";
import { authMiddleware, requireRole } from "../middleware/auth.js";

// Port du domaine "member" (Express: routes/memberRoute.js + controllers/memberController.js pour la partie
// publique, routes/admin/members.js + controllers/admin/memberController.js pour l'admin).
// Stockage : Cloudflare D1 (binding "DB"), table "members".
const memberRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToMember(row) {
  if (!row) return null;
  return { ...row, _id: row.id, interests: row.interests ? JSON.parse(row.interests) : [] };
}

// --- Public : POST /api/member (saveMember) ---
memberRouter.post("/", async (c) => {
  try {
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

    const id = genId();
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO members (id, full_name, email, phone, country_city, other_country, dob, gender, other_gender, role, availability, interests, other_interest, motivation, consent, status, handled_by, handled_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'pending', NULL, NULL, ?)`
    )
      .bind(
        id,
        fullName,
        email,
        phone || null,
        countryCity,
        otherCountry || null,
        dob || null,
        gender || null,
        otherGender || null,
        role || null,
        availability || null,
        JSON.stringify(interests || []),
        otherInterest || null,
        motivation,
        now
      )
      .run();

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
    const page = Number(c.req.query("page") || 1);
    const limit = Number(c.req.query("limit") || 25);
    const offset = (page - 1) * limit;

    const { results } = await c.env.DB.prepare(
      "SELECT * FROM members ORDER BY created_at DESC LIMIT ? OFFSET ?"
    )
      .bind(limit, offset)
      .all();
    const { total } = await c.env.DB.prepare("SELECT COUNT(*) as total FROM members").first();

    return c.json({ items: results.map(rowToMember), total, page, limit });
  } catch (err) {
    console.error(err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

adminMember.patch("/:id/approve", async (c) => {
  try {
    const id = c.req.param("id");
    const user = c.get("user");
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      "UPDATE members SET status = 'approved', handled_by = ?, handled_at = ? WHERE id = ?"
    )
      .bind(user?.id || user?.sub || null, now, id)
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM members WHERE id = ?").bind(id).first();
    return c.json({ ok: true, member: rowToMember(updated) });
  } catch (err) {
    console.error(err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

adminMember.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    await c.env.DB.prepare("DELETE FROM members WHERE id = ?").bind(id).run();
    return c.json({ ok: true });
  } catch (err) {
    console.error(err);
    return c.json({ error: "Erreur serveur" }, 500);
  }
});

memberRouter.route("/admin", adminMember);

export { memberRouter, adminMember };
