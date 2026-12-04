import { Hono } from "hono";
import { SignJWT } from "jose";
import bcrypt from "bcryptjs";
import { authMiddleware } from "../../middleware/auth.js";

// Port de controllers/numsal/authController.js + routes/numsal/authRoutes.js
// (Express). Stockage : Cloudflare D1 (binding "DB"), table "numsal_users".
// Plateforme NumSAL (numsal.ampbenin.org) — INDÉPENDANTE de gestionamp,
// rôles APPRENANT/FORMATEUR/TUTEUR/ADMIN.
//
// Secret JWT : attendu en c.env.NUMSAL_JWT_SECRET (distinct de JWT_SECRET
// gestionamp, car config/jwt.js côté Express définit jwtConfig.numsal.secret
// séparément de jwtConfig.gestionamp.secret). À confirmer/configurer par le
// chef d'équipe via `wrangler secret put NUMSAL_JWT_SECRET`.
//
// OMIS DANS CE PORTAGE (même limitation que gestionamp/auth.routes.js) : la
// limite de tentatives de connexion PAR COMPTE (utils/loginAttemptLimiter.js
// côté Express, en mémoire, incompatible avec le modèle sans état partagé
// d'un Worker). Reproduire nécessiterait un Durable Object ou KV — hors
// périmètre de ce portage initial. Résultat : le login n'a ici AUCUNE limite
// de tentatives (y compris pour les comptes ADMIN, qui en étaient de toute
// façon exemptés côté Express).

const numsalAuthRouter = new Hono();

async function generateToken(c, user) {
  const secretKey = new TextEncoder().encode(c.env.NUMSAL_JWT_SECRET);
  return new SignJWT({
    id: user.id,
    role: user.role,
    mustChangePassword: !!user.must_change_password,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1d") // config/jwt.js : jwtConfig.numsal.expiresIn (hypothèse "1d", comme gestionamp)
    .sign(secretKey);
}

// --- POST /numsal/api/auth/register ---
// Inscription en libre-service — toujours créée avec le rôle APPRENANT,
// jamais accepté depuis le corps de la requête (voir authController.register).
numsalAuthRouter.post("/register", async (c) => {
  try {
    const { name, email, password } = await c.req.json().catch(() => ({}));

    if (!name || !email || !password) {
      return c.json({ message: "Nom, email et mot de passe requis" }, 400);
    }
    if (password.length < 8) {
      return c.json({ message: "Le mot de passe doit contenir au moins 8 caractères" }, 400);
    }

    const existing = await c.env.DB.prepare("SELECT id FROM numsal_users WHERE email = ?")
      .bind(email)
      .first();
    if (existing) {
      return c.json({ message: "Un compte existe déjà avec cet email" }, 409);
    }

    const hashed = await bcrypt.hash(password, 10);
    const id = crypto.randomUUID().replace(/-/g, "");
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO numsal_users (id, name, email, password, role, must_change_password, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'APPRENANT', 0, 1, ?, ?)`
    )
      .bind(id, name, email, hashed, now, now)
      .run();

    const user = { id, name, role: "APPRENANT", must_change_password: 0 };
    const token = await generateToken(c, user);

    return c.json(
      {
        token,
        user: {
          id,
          name,
          role: "APPRENANT",
          mustChangePassword: false,
        },
      },
      201
    );
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// --- POST /numsal/api/auth/login ---
numsalAuthRouter.post("/login", async (c) => {
  try {
    const { email, password } = await c.req.json().catch(() => ({}));

    if (!email || !password) {
      return c.json({ message: "Email et mot de passe requis" }, 400);
    }

    const user = await c.env.DB.prepare(
      "SELECT * FROM numsal_users WHERE email = ? AND is_active = 1"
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

    return c.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        role: user.role,
        mustChangePassword: !!user.must_change_password,
      },
    });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// --- POST /numsal/api/auth/change-password ---
// Protégé — accessible même si mustChangePassword=true (pas de garde
// supplémentaire ici, comme côté Express).
numsalAuthRouter.post("/change-password", authMiddleware(), async (c) => {
  try {
    const authUser = c.get("user");
    const { newPassword } = await c.req.json().catch(() => ({}));

    if (!newPassword || newPassword.length < 8) {
      return c.json({ message: "Le nouveau mot de passe doit contenir au moins 8 caractères" }, 400);
    }

    const user = await c.env.DB.prepare("SELECT * FROM numsal_users WHERE id = ?")
      .bind(authUser.id)
      .first();
    if (!user) {
      return c.json({ message: "Utilisateur introuvable" }, 404);
    }

    const hashed = await bcrypt.hash(newPassword, 10);
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      "UPDATE numsal_users SET password = ?, must_change_password = 0, updated_at = ? WHERE id = ?"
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
  // Pas de SDK `resend` npm : appel HTTP direct, même pattern que
  // gestionamp/auth.routes.js. c.env.RESEND_API_KEY attendu.
  return fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: "NumSAL <onboarding@resend.dev>",
      to,
      subject,
      text,
      html,
    }),
  });
}

// --- POST /numsal/api/auth/forgot-password ---
numsalAuthRouter.post("/forgot-password", async (c) => {
  const genericResponse = {
    message: "Si un compte existe avec cet email, un lien de réinitialisation a été envoyé.",
  };

  try {
    const { email } = await c.req.json().catch(() => ({}));
    if (!email) {
      return c.json({ message: "Email requis" }, 400);
    }

    const user = await c.env.DB.prepare(
      "SELECT * FROM numsal_users WHERE email = ? AND is_active = 1"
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
      "UPDATE numsal_users SET password_reset_token_hash = ?, password_reset_expires = ?, updated_at = ? WHERE id = ?"
    )
      .bind(tokenHash, expires, new Date().toISOString(), user.id)
      .run();

    // c.env.NUMSAL_FRONTEND_URL attendu (ex: "https://numsal.ampbenin.org"),
    // sinon valeur par défaut identique à utils/numsalFrontendUrl.js côté Express.
    const frontendBase = c.env.NUMSAL_FRONTEND_URL || "https://numsal.ampbenin.org";
    const resetUrl = `${frontendBase}/reset-password?token=${rawToken}&email=${encodeURIComponent(email)}`;

    try {
      await sendResendEmail(c, {
        to: email,
        subject: "Réinitialisation de votre mot de passe — NumSAL",
        text: `Bonjour ${user.name},\n\nVous avez demandé la réinitialisation de votre mot de passe NumSAL.\nCliquez sur ce lien (valable 1 heure) pour choisir un nouveau mot de passe :\n${resetUrl}\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez cet email.`,
        html: `<p>Bonjour ${user.name},</p><p>Vous avez demandé la réinitialisation de votre mot de passe NumSAL.</p><p><a href="${resetUrl}">Cliquez ici pour choisir un nouveau mot de passe</a> (lien valable 1 heure).</p><p>Si vous n'êtes pas à l'origine de cette demande, ignorez cet email.</p>`,
      });
    } catch (mailError) {
      console.error("Erreur envoi email réinitialisation NumSAL:", mailError.message);
    }

    return c.json(genericResponse);
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

// --- POST /numsal/api/auth/reset-password ---
numsalAuthRouter.post("/reset-password", async (c) => {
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
      "SELECT * FROM numsal_users WHERE email = ? AND password_reset_token_hash = ? AND password_reset_expires > ?"
    )
      .bind(email, tokenHash, new Date().toISOString())
      .first();

    if (!user) {
      return c.json({ message: "Lien de réinitialisation invalide ou expiré" }, 400);
    }

    const hashed = await bcrypt.hash(newPassword, 10);
    await c.env.DB.prepare(
      "UPDATE numsal_users SET password = ?, must_change_password = 0, password_reset_token_hash = NULL, password_reset_expires = NULL, updated_at = ? WHERE id = ?"
    )
      .bind(hashed, new Date().toISOString(), user.id)
      .run();

    return c.json({ message: "Mot de passe réinitialisé avec succès. Vous pouvez vous connecter." });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

export { numsalAuthRouter };
