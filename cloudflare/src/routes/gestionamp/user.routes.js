import { Hono } from "hono";
import bcrypt from "bcryptjs";
import { authMiddleware, requireRole } from "../../middleware/auth.js";
import { uploadToCloudinary } from "../../lib/cloudinaryUpload.js";

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 Mo
const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/svg+xml"];

// Port de controllers/gestionamp/userController.js + routes/gestionamp/userRoutes.js
// (Express). Stockage : Cloudflare D1 (binding "DB"), table "gestionamp_users".
// coordinationCommunaleId / institutionSpecialiseeId : IDs bruts, jamais peuplés
// (voir commentaire en tête de auth.routes.js et de la migration 0003).

const userRouter = new Hono();

const ALLOWED_ROLES = ["ADMIN", "EC", "IS", "EDITOR", "SUPERVISEUR", "PARTENAIRE"];

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function rowToUser(row) {
  if (!row) return null;
  const { password, password_reset_token_hash, password_reset_expires, ...rest } = row;
  return {
    ...rest,
    supervisedAssignments: row.supervised_assignments ? JSON.parse(row.supervised_assignments) : [],
    partnerProgramIds: row.partner_program_ids ? JSON.parse(row.partner_program_ids) : [],
  };
}

async function sendResendEmail(c, { to, subject, text, html }) {
  // Voir auth.routes.js : c.env.RESEND_API_KEY attendu.
  return fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: "AMP BENIN <candidatures@ampbenin.org>", to, subject, text, html }),
  });
}

// --- GET /gestionamp/api/users/staff-directory --- ADMIN + EDITOR
userRouter.get(
  "/staff-directory",
  authMiddleware(),
  requireRole("ADMIN", "EDITOR"),
  async (c) => {
    try {
      const { results } = await c.env.DB.prepare(
        "SELECT id, name, email, role, supervised_assignments, partner_program_ids, partner_logo_url FROM gestionamp_users"
      ).all();
      return c.json(
        results.map((row) => ({
          // Mongoose renvoie toujours _id (jamais exclu par un simple .select() sans "-_id") —
          // le front (VolunteerProgramEditor.jsx notamment) matche les réviseurs/superviseurs
          // affectés via u._id : son absence ici cassait silencieusement tout matching.
          id: row.id,
          _id: row.id,
          name: row.name,
          email: row.email,
          role: row.role,
          supervisedAssignments: row.supervised_assignments ? JSON.parse(row.supervised_assignments) : [],
          partnerProgramIds: row.partner_program_ids ? JSON.parse(row.partner_program_ids) : [],
          partnerLogoUrl: row.partner_logo_url,
        }))
      );
    } catch (error) {
      console.error(error);
      return c.json({ message: "Erreur serveur", error: error.message }, 500);
    }
  }
);

// Toutes les routes ci-dessous sont ADMIN uniquement (router.use(...) côté Express).
const adminUser = new Hono();
adminUser.use("*", authMiddleware());
adminUser.use("*", requireRole("ADMIN"));

// --- POST /gestionamp/api/users/ ---
adminUser.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { name, email, password, role, coordinationCommunaleId, institutionSpecialiseeId } = body;

    if (!ALLOWED_ROLES.includes(role)) {
      return c.json({ message: "Rôle invalide" }, 400);
    }
    if (role === "EC" && !coordinationCommunaleId) {
      return c.json({ message: "coordinationCommunaleId requis pour un EC" }, 400);
    }
    if (role === "IS" && !institutionSpecialiseeId) {
      return c.json({ message: "institutionSpecialiseeId requis pour un IS" }, 400);
    }

    const existing = await c.env.DB.prepare("SELECT * FROM gestionamp_users WHERE email = ?")
      .bind(email)
      .first();

    const now = new Date().toISOString();

    if (existing) {
      if (existing.role === "ADMIN") {
        return c.json(
          { message: "Ce compte est déjà ADMIN — changez son rôle manuellement si c'est vraiment voulu." },
          409
        );
      }

      await c.env.DB.prepare(
        "UPDATE gestionamp_users SET role = ?, name = ?, coordination_communale_id = ?, institution_specialisee_id = ?, updated_at = ? WHERE id = ?"
      )
        .bind(
          role,
          name || existing.name,
          role === "EC" ? coordinationCommunaleId : null,
          role === "IS" ? institutionSpecialiseeId : null,
          now,
          existing.id
        )
        .run();

      return c.json({
        message: `Compte existant renommé ${role} avec succès (aucun nouveau compte créé).`,
        user: { id: existing.id, name: name || existing.name, email: existing.email, role },
      });
    }

    const id = genId();
    const hashed = await bcrypt.hash(password, 10);

    await c.env.DB.prepare(
      `INSERT INTO gestionamp_users
       (id, name, email, password, role, coordination_communale_id, institution_specialisee_id, supervised_assignments, partner_program_ids, partner_logo_url, must_change_password, is_active, password_reset_token_hash, password_reset_expires, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '[]', '[]', NULL, 1, 1, NULL, NULL, ?, ?)`
    )
      .bind(
        id,
        name,
        email,
        hashed,
        role,
        role === "EC" ? coordinationCommunaleId : null,
        role === "IS" ? institutionSpecialiseeId : null,
        now,
        now
      )
      .run();

    return c.json(
      { message: "Utilisateur créé avec succès", user: { id, name, email, role } },
      201
    );
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /gestionamp/api/users/:id/send-invite ---
adminUser.post("/:id/send-invite", async (c) => {
  try {
    const id = c.req.param("id");
    const user = await c.env.DB.prepare("SELECT * FROM gestionamp_users WHERE id = ?").bind(id).first();
    if (!user) {
      return c.json({ message: "Utilisateur introuvable" }, 404);
    }

    const rawToken = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
    const tokenHashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawToken));
    const tokenHash = [...new Uint8Array(tokenHashBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(); // 7 jours

    await c.env.DB.prepare(
      "UPDATE gestionamp_users SET password_reset_token_hash = ?, password_reset_expires = ?, updated_at = ? WHERE id = ?"
    )
      .bind(tokenHash, expires, new Date().toISOString(), user.id)
      .run();

    const setPasswordUrl = `${c.env.PROGRAMME_FRONTEND_BASE}/reset-password?token=${rawToken}&email=${encodeURIComponent(user.email)}`;

    try {
      await sendResendEmail(c, {
        to: user.email,
        subject: "Votre compte AMP BENIN a été créé",
        text: `Bonjour ${user.name},\n\nUn compte vous a été créé sur la plateforme de gestion AMP BENIN.\nCliquez sur ce lien (valable 7 jours) pour définir votre mot de passe et vous connecter :\n${setPasswordUrl}\n\nSi vous ne vous attendiez pas à cet email, ignorez-le.`,
        html: `<p>Bonjour ${user.name},</p><p>Un compte vous a été créé sur la plateforme de gestion AMP BENIN.</p><p style="text-align:center;margin:28px 0;"><a href="${setPasswordUrl}" style="display:inline-block;background:#1B4332;color:#FFFFFF;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:700;">Définir mon mot de passe et me connecter</a></p><p>Ce lien est valable 7 jours. Si vous ne vous attendiez pas à cet email, ignorez-le.</p>`,
      });
    } catch (mailError) {
      console.error("Erreur envoi email d'invitation:", mailError.message);
      return c.json({ message: "Compte trouvé mais l'email n'a pas pu être envoyé — réessayez." }, 502);
    }

    return c.json({ message: `Email d'invitation envoyé à ${user.email}` });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /gestionamp/api/users/ ---
adminUser.get("/", async (c) => {
  try {
    const { results } = await c.env.DB.prepare("SELECT * FROM gestionamp_users ORDER BY created_at DESC").all();
    return c.json(results.map(rowToUser));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /gestionamp/api/users/:id/status ---
adminUser.patch("/:id/status", async (c) => {
  try {
    const id = c.req.param("id");
    const authUser = c.get("user");
    const user = await c.env.DB.prepare("SELECT * FROM gestionamp_users WHERE id = ?").bind(id).first();
    if (!user) {
      return c.json({ message: "Utilisateur introuvable" }, 404);
    }
    if (String(user.id) === String(authUser.id)) {
      return c.json({ message: "Impossible de modifier son propre statut" }, 400);
    }

    const nextActive = user.is_active ? 0 : 1;
    await c.env.DB.prepare("UPDATE gestionamp_users SET is_active = ?, updated_at = ? WHERE id = ?")
      .bind(nextActive, new Date().toISOString(), id)
      .run();

    return c.json({ message: `Compte ${nextActive ? "activé" : "désactivé"} avec succès` });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PATCH /gestionamp/api/users/:id ---
adminUser.patch("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const user = await c.env.DB.prepare("SELECT * FROM gestionamp_users WHERE id = ?").bind(id).first();
    if (!user) {
      return c.json({ message: "Utilisateur introuvable" }, 404);
    }

    const body = await c.req.json().catch(() => ({}));
    const { name, email, role, coordinationCommunaleId, institutionSpecialiseeId, password } = body;

    if (role && role !== user.role) {
      if (user.role === "ADMIN") {
        return c.json(
          { message: "Ce compte est ADMIN — changez son rôle manuellement dans la base si c'est vraiment voulu." },
          409
        );
      }
      if (!ALLOWED_ROLES.includes(role)) {
        return c.json({ message: "Rôle invalide" }, 400);
      }
    }

    const nextRole = role || user.role;
    if (nextRole === "EC" && !(coordinationCommunaleId || user.coordination_communale_id)) {
      return c.json({ message: "coordinationCommunaleId requis pour un EC" }, 400);
    }
    if (nextRole === "IS" && !(institutionSpecialiseeId || user.institution_specialisee_id)) {
      return c.json({ message: "institutionSpecialiseeId requis pour un IS" }, 400);
    }

    let nextEmail = user.email;
    if (email && email.toLowerCase().trim() !== user.email) {
      const taken = await c.env.DB.prepare("SELECT id FROM gestionamp_users WHERE email = ? AND id != ?")
        .bind(email.toLowerCase().trim(), user.id)
        .first();
      if (taken) {
        return c.json({ message: "Cet email est déjà utilisé par un autre compte" }, 409);
      }
      nextEmail = email.toLowerCase().trim();
    }

    const nextName = name || user.name;
    let nextCC = user.coordination_communale_id;
    let nextIS = user.institution_specialisee_id;

    if (role) {
      nextCC = role === "EC" ? coordinationCommunaleId || user.coordination_communale_id : null;
      nextIS = role === "IS" ? institutionSpecialiseeId || user.institution_specialisee_id : null;
    } else {
      if (user.role === "EC" && coordinationCommunaleId) nextCC = coordinationCommunaleId;
      if (user.role === "IS" && institutionSpecialiseeId) nextIS = institutionSpecialiseeId;
    }

    let nextPassword = user.password;
    if (password) {
      if (password.length < 8) {
        return c.json({ message: "Le mot de passe doit contenir au moins 8 caractères" }, 400);
      }
      nextPassword = await bcrypt.hash(password, 10);
    }

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE gestionamp_users SET name = ?, email = ?, role = ?, coordination_communale_id = ?, institution_specialisee_id = ?, password = ?, updated_at = ? WHERE id = ?`
    )
      .bind(nextName, nextEmail, nextRole, nextCC, nextIS, nextPassword, now, user.id)
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM gestionamp_users WHERE id = ?").bind(user.id).first();
    return c.json({ message: "Compte mis à jour avec succès", user: rowToUser(updated) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /gestionamp/api/users/:id ---
adminUser.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const authUser = c.get("user");
    const user = await c.env.DB.prepare("SELECT * FROM gestionamp_users WHERE id = ?").bind(id).first();
    if (!user) {
      return c.json({ message: "Utilisateur introuvable" }, 404);
    }
    if (String(user.id) === String(authUser.id)) {
      return c.json({ message: "Impossible de supprimer son propre compte" }, 400);
    }

    if (user.role === "ADMIN") {
      const { count } = await c.env.DB.prepare(
        "SELECT COUNT(*) as count FROM gestionamp_users WHERE role = 'ADMIN' AND id != ?"
      )
        .bind(user.id)
        .first();
      if (count === 0) {
        return c.json({ message: "Impossible de supprimer le dernier compte ADMIN restant" }, 400);
      }
    }

    await c.env.DB.prepare("DELETE FROM gestionamp_users WHERE id = ?").bind(id).run();
    return c.json({ message: "Compte supprimé avec succès" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /gestionamp/api/users/:id/partner-logo ---
// Port de controllers/gestionamp/userController.js#uploadPartnerLogoForUser :
// ADMIN définit/corrige le logo d'un compte PARTENAIRE en particulier. Upload
// signé direct vers Cloudinary (voir lib/cloudinaryUpload.js).
adminUser.post("/:id/partner-logo", async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM gestionamp_users WHERE id = ?").bind(id).first();
    if (!existing) {
      return c.json({ message: "Utilisateur introuvable" }, 404);
    }
    if (existing.role !== "PARTENAIRE") {
      return c.json({ message: "Ce compte n'est pas un partenaire" }, 400);
    }

    const body = await c.req.parseBody().catch(() => ({}));
    const file = body.file;

    if (!(file instanceof File)) {
      return c.json({ message: "Aucun fichier reçu" }, 400);
    }
    if (file.size > MAX_FILE_SIZE) {
      return c.json({ message: "Fichier trop volumineux (max 10 Mo)" }, 400);
    }
    if (file.type && !ALLOWED_IMAGE_TYPES.includes(file.type)) {
      return c.json({ message: "Type de fichier non autorisé (image attendue)" }, 400);
    }

    let uploaded;
    try {
      uploaded = await uploadToCloudinary(c.env.CLOUDINARY_URL, file, { folder: "ong-site/partner-logos" });
    } catch (uploadError) {
      console.error(uploadError);
      return c.json({ message: "Échec de l'upload vers Cloudinary", error: uploadError.message }, 500);
    }

    await c.env.DB.prepare("UPDATE gestionamp_users SET partner_logo_url = ? WHERE id = ?")
      .bind(uploaded.secureUrl, id)
      .run();

    return c.json({ message: "Logo du partenaire mis à jour", partnerLogoUrl: uploaded.secureUrl });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

userRouter.route("/", adminUser);

export { userRouter, adminUser };
