import { Hono } from "hono";
import { SignJWT } from "jose";
import bcrypt from "bcryptjs";
import { authMiddleware } from "../../middleware/auth.js";

// Port de controllers/gestionamp/authController.js + routes/gestionamp/authRoutes.js
// (Express). Stockage : Cloudflare D1 (binding "DB"), table "gestionamp_users".
//
// OMIS DANS CE PORTAGE : la limite de tentatives de connexion PAR COMPTE
// (utils/loginAttemptLimiter.js côté Express). Ce mécanisme tient un
// compteur en mémoire (Map) partagé entre requêtes d'un même process Node
// longue durée — ça n'a pas de sens dans un Worker, où chaque requête peut
// atterrir sur un isolat différent, sans mémoire partagée garantie entre
// deux appels. Reproduire ce garde-fou nécessiterait soit un Durable Object
// (compteur par compte, cohérent), soit KV avec TTL (approximatif, sujet à
// races) — hors périmètre de ce portage initial. Résultat : le login n'a ici
// AUCUNE limite de tentatives, à traiter dans un portage ultérieur dédié.
//
// Même simplification que userController.js/authController.js côté coordination/
// institution : coordinationCommunaleId / institutionSpecialiseeId restent de
// simples IDs bruts, jamais peuplés (pas de table correspondante en D1 ici).

const authRouter = new Hono();

async function generateToken(c, user) {
  const secretKey = new TextEncoder().encode(c.env.JWT_SECRET);
  return new SignJWT({
    id: user.id,
    role: user.role,
    coordinationCommunaleId: user.coordination_communale_id || null,
    institutionSpecialiseeId: user.institution_specialisee_id || null,
    mustChangePassword: !!user.must_change_password,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1d") // config/jwt.js : expiresIn "1d"
    .sign(secretKey);
}

function rowToPublicUser(row) {
  if (!row) return null;
  const { password, password_reset_token_hash, password_reset_expires, ...rest } = row;
  return {
    ...rest,
    supervisedAssignments: row.supervised_assignments ? JSON.parse(row.supervised_assignments) : [],
    partnerProgramIds: row.partner_program_ids ? JSON.parse(row.partner_program_ids) : [],
  };
}

// --- POST /gestionamp/api/auth/login ---
authRouter.post("/login", async (c) => {
  try {
    const { email, password } = await c.req.json().catch(() => ({}));

    if (!email || !password) {
      return c.json({ message: "Email et mot de passe requis" }, 400);
    }

    const user = await c.env.DB.prepare(
      "SELECT * FROM gestionamp_users WHERE email = ? AND is_active = 1"
    )
      .bind(email)
      .first();

    if (!user) {
      return c.json({ message: "Identifiants invalides" }, 401);
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return c.json({ message: "Identifiants invalides" }, 401);
    }

    const token = await generateToken(c, user);

    // logPartnerActivity (utils/partnerActivityLogger.js) non porté : hors
    // périmètre (pas de table d'activité partenaire créée ici).

    return c.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        role: user.role,
        coordinationCommunaleId: user.coordination_communale_id || null,
        institutionSpecialiseeId: user.institution_specialisee_id || null,
        mustChangePassword: !!user.must_change_password,
      },
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// --- GET /gestionamp/api/auth/me ---
authRouter.get("/me", authMiddleware(), async (c) => {
  try {
    const authUser = c.get("user");
    const user = await c.env.DB.prepare("SELECT * FROM gestionamp_users WHERE id = ?")
      .bind(authUser.id)
      .first();

    if (!user) {
      return c.json({ message: "Utilisateur introuvable" }, 404);
    }

    return c.json(rowToPublicUser(user));
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// --- POST /gestionamp/api/auth/change-password ---
authRouter.post("/change-password", authMiddleware(), async (c) => {
  try {
    const authUser = c.get("user");
    const { newPassword } = await c.req.json().catch(() => ({}));

    if (!newPassword || newPassword.length < 8) {
      return c.json({ message: "Le nouveau mot de passe doit contenir au moins 8 caractères" }, 400);
    }

    const user = await c.env.DB.prepare("SELECT * FROM gestionamp_users WHERE id = ?")
      .bind(authUser.id)
      .first();
    if (!user) {
      return c.json({ message: "Utilisateur introuvable" }, 404);
    }

    const hashed = await bcrypt.hash(newPassword, 10);
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      "UPDATE gestionamp_users SET password = ?, must_change_password = 0, updated_at = ? WHERE id = ?"
    )
      .bind(hashed, now, user.id)
      .run();

    const token = await generateToken(c, { ...user, password: hashed, must_change_password: 0 });

    return c.json({ message: "Mot de passe modifié avec succès", token });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

async function sendResendEmail(c, { to, subject, text, html }) {
  // Pas de SDK `resend` npm (non vérifié compatible Workers) : appel HTTP direct.
  // c.env.RESEND_API_KEY attendu (clé API Resend, à configurer via `wrangler secret put`).
  return fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: "AMP BENIN <candidatures@ampbenin.org>",
      to,
      subject,
      text,
      html,
    }),
  });
}

// --- POST /gestionamp/api/auth/forgot-password ---
authRouter.post("/forgot-password", async (c) => {
  const genericResponse = {
    message: "Si un compte existe avec cet email, un lien de réinitialisation a été envoyé.",
  };

  try {
    const { email } = await c.req.json().catch(() => ({}));
    if (!email) {
      return c.json({ message: "Email requis" }, 400);
    }

    const user = await c.env.DB.prepare(
      "SELECT * FROM gestionamp_users WHERE email = ? AND is_active = 1"
    )
      .bind(email)
      .first();
    if (!user) {
      return c.json(genericResponse);
    }

    const rawToken = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
    const tokenHashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawToken));
    const tokenHash = [...new Uint8Array(tokenHashBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 1h

    await c.env.DB.prepare(
      "UPDATE gestionamp_users SET password_reset_token_hash = ?, password_reset_expires = ?, updated_at = ? WHERE id = ?"
    )
      .bind(tokenHash, expires, new Date().toISOString(), user.id)
      .run();

    // c.env.PROGRAMME_FRONTEND_BASE attendu (ex: "https://programme.ampbenin.org",
    // voir utils/programmeFrontendUrl.js côté Express).
    const resetUrl = `${c.env.PROGRAMME_FRONTEND_BASE}/reset-password?token=${rawToken}&email=${encodeURIComponent(email)}`;

    try {
      await sendResendEmail(c, {
        to: email,
        subject: "Réinitialisation de votre mot de passe — AMP BENIN",
        text: `Bonjour ${user.name},\n\nVous avez demandé la réinitialisation de votre mot de passe.\nCliquez sur ce lien (valable 1 heure) pour choisir un nouveau mot de passe :\n${resetUrl}\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez cet email.`,
        html: `<p>Bonjour ${user.name},</p><p>Vous avez demandé la réinitialisation de votre mot de passe.</p><p><a href="${resetUrl}">Cliquez ici pour choisir un nouveau mot de passe</a> (lien valable 1 heure).</p><p>Si vous n'êtes pas à l'origine de cette demande, ignorez cet email.</p>`,
      });
    } catch (mailError) {
      console.error("Erreur envoi email réinitialisation:", mailError.message);
    }

    return c.json(genericResponse);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// --- POST /gestionamp/api/auth/reset-password ---
authRouter.post("/reset-password", async (c) => {
  try {
    const { email, token, newPassword } = await c.req.json().catch(() => ({}));

    if (!email || !token || !newPassword) {
      return c.json({ message: "Champs requis manquants" }, 400);
    }
    if (newPassword.length < 8) {
      return c.json({ message: "Le nouveau mot de passe doit contenir au moins 8 caractères" }, 400);
    }

    const tokenHashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const tokenHash = [...new Uint8Array(tokenHashBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");

    const user = await c.env.DB.prepare(
      "SELECT * FROM gestionamp_users WHERE email = ? AND password_reset_token_hash = ? AND password_reset_expires > ?"
    )
      .bind(email, tokenHash, new Date().toISOString())
      .first();

    if (!user) {
      return c.json({ message: "Lien de réinitialisation invalide ou expiré" }, 400);
    }

    const hashed = await bcrypt.hash(newPassword, 10);
    await c.env.DB.prepare(
      "UPDATE gestionamp_users SET password = ?, must_change_password = 0, password_reset_token_hash = NULL, password_reset_expires = NULL, updated_at = ? WHERE id = ?"
    )
      .bind(hashed, new Date().toISOString(), user.id)
      .run();

    return c.json({ message: "Mot de passe réinitialisé avec succès. Vous pouvez vous connecter." });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

export { authRouter };
