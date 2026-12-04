import { Hono } from "hono";
import { SignJWT } from "jose";
import bcrypt from "bcryptjs";
import { authMiddleware } from "../../middleware/auth.js";

// Port de controllers/volunteerAuthController.js + routes/volunteerAuthRoute.js
// (Express). Stockage : Cloudflare D1 (binding "DB"), tables "volunteers" et
// "volunteer_sanctions" (voir migration 0026). Comptes "Mon espace" — le
// compte EST le profil Volunteer, pas une collection séparée (contrairement
// à numsal_users) : "s'inscrire" = trouver-ou-créer la fiche par email, puis
// envoyer un lien pour définir un mot de passe (jamais de mot de passe en
// clair par email).
//
// Secret JWT : attendu en c.env.VOLUNTEER_JWT_SECRET (distinct de JWT_SECRET
// gestionamp, car config/jwt.js côté Express définit jwtConfig.volunteer.secret
// séparément — mais avec un REPLI sur process.env.JWT_SECRET si
// JWT_SECRET_VOLUNTEER n'est pas défini). JWT_SECRET_VOLUNTEER n'est
// probablement PAS configuré en prod Express à ce jour : à vérifier, mais si
// c'est le cas, configurer VOLUNTEER_JWT_SECRET ici avec la MÊME valeur que
// JWT_SECRET (sinon les tokens signés par l'un des deux backends ne seraient
// pas vérifiables par l'autre). À confirmer/configurer par le chef d'équipe
// via `wrangler secret put VOLUNTEER_JWT_SECRET`.
//
// Expiration : "7d" (PAS "1d" comme gestionamp/numsal) — voir
// config/jwt.js#volunteer.expiresIn, usage occasionnel/faible enjeu.
//
// OMIS DANS CE PORTAGE (même limitation que gestionamp/auth.routes.js et
// numsal/auth.routes.js) : la limite de tentatives de connexion PAR COMPTE
// (utils/loginAttemptLimiter.js côté Express, en mémoire) — nécessiterait un
// Durable Object ou KV, hors périmètre de ce portage initial.
//
// NON PORTÉ ICI (hors périmètre de cette tâche — voir le brief) : l'envoi
// réel d'email (sendSetPasswordLink côté Express utilise Resend + un template
// de marque dédié "AMP BÉNIN — Volontariat"). Ici, on suit le pattern déjà
// utilisé dans numsal/auth.routes.js (appel HTTP direct à l'API Resend, sans
// template de marque) — à adapter si un template équivalent doit être porté.

const volunteerAuthRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

async function sha256Hex(input) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function generateToken(c, volunteer) {
  const secretKey = new TextEncoder().encode(c.env.VOLUNTEER_JWT_SECRET || c.env.JWT_SECRET);
  return new SignJWT({ id: volunteer.id, email: volunteer.email })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("7d") // config/jwt.js#volunteer.expiresIn
    .sign(secretKey);
}

function toPublicVolunteer(row) {
  return { id: row.id, _id: row.id, prenom: row.prenom, nom: row.nom, email: row.email };
}

/* -------------------- Interne : générer + persister un lien de définition de mot de passe -------------------- */
async function generateSetPasswordUrl(c, volunteer) {
  const rawToken = genId() + genId();
  const tokenHash = await sha256Hex(rawToken);
  const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 1h

  await c.env.DB.prepare(
    "UPDATE volunteers SET password_reset_token_hash = ?, password_reset_expires = ?, updated_at = ? WHERE id = ?"
  )
    .bind(tokenHash, expires, new Date().toISOString(), volunteer.id)
    .run();

  // c.env.PROGRAMME_FRONTEND_BASE : même sous-domaine que gestionamp — voir
  // utils/programmeFrontendUrl.js côté Express / gestionamp/auth.routes.js ici.
  const frontendBase = c.env.PROGRAMME_FRONTEND_BASE || "https://programme.ampbenin.org";
  return `${frontendBase}/mon-espace/definir-mot-de-passe?token=${rawToken}&email=${encodeURIComponent(volunteer.email)}`;
}

/* -------------------- Interne : envoyer l'email dédié avec ce lien -------------------- */
async function sendSetPasswordLink(c, volunteer, { isNewAccount }) {
  const setUrl = await generateSetPasswordUrl(c, volunteer);
  const title = isNewAccount ? "Activez votre espace volontaire" : "Définir un nouveau mot de passe";
  const intro = isNewAccount
    ? "Votre espace volontaire AMP BÉNIN est prêt. Cliquez ci-dessous pour choisir votre mot de passe et y accéder :"
    : "Cliquez ci-dessous pour choisir un nouveau mot de passe :";

  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${c.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: c.env.RESEND_FROM_EMAIL || "VOLONTAIRE AMP BENIN <candidatures@ampbenin.org>",
        to: volunteer.email,
        subject: `${title} — AMP BÉNIN`,
        text: `Bonjour ${volunteer.prenom},\n\n${intro}\n${setUrl}\n\n(Lien valable 1 heure. Si vous n'êtes pas à l'origine de cette demande, ignorez cet email.)`,
        html: `<p>Bonjour ${volunteer.prenom},</p><p>${intro}</p><p><a href="${setUrl}">Définir mon mot de passe</a></p><p style="font-size:13px;color:#7A7A7A;">Ce lien est valable 1 heure. Si vous n'êtes pas à l'origine de cette demande, ignorez cet email.</p>`,
      }),
    });
  } catch (mailError) {
    console.error("Erreur envoi email lien mot de passe volontaire:", mailError.message);
  }
}

/* -------------------- Public : inscription libre -------------------- */
volunteerAuthRouter.post("/register", async (c) => {
  const genericResponse = {
    message: "Si cet email n'est pas déjà associé à un compte actif, vous allez recevoir un lien pour définir votre mot de passe.",
  };
  try {
    const { prenom, nom, email, telephone } = await c.req.json().catch(() => ({}));
    if (!prenom || !nom || !email) {
      return c.json({ message: "Prénom, nom et email requis" }, 400);
    }

    const normalizedEmail = email.toLowerCase().trim();
    let volunteer = await c.env.DB.prepare("SELECT * FROM volunteers WHERE email = ?")
      .bind(normalizedEmail)
      .first();

    if (!volunteer) {
      const id = genId();
      const now = new Date().toISOString();
      const fullName = `${nom} ${prenom}`;
      await c.env.DB.prepare(
        `INSERT INTO volunteers (id, nom, prenom, full_name, email, telephone, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
        .bind(id, nom, prenom, fullName, normalizedEmail, telephone || "", now, now)
        .run();
      volunteer = { id, nom, prenom, email: normalizedEmail, telephone: telephone || "" };
      await sendSetPasswordLink(c, volunteer, { isNewAccount: true });
    } else if (!volunteer.password) {
      // Profil déjà connu (créé par le staff ou via une candidature) mais
      // jamais activé — on lui envoie le lien pour réclamer son compte.
      await sendSetPasswordLink(c, volunteer, { isNewAccount: true });
    }
    // Si un mot de passe existe déjà : rien de nouveau n'est envoyé (réponse
    // générique quand même, anti-énumération).

    return c.json(genericResponse);
  } catch (error) {
    console.error(error);
    return c.json(genericResponse);
  }
});

/* -------------------- Public : connexion -------------------- */
volunteerAuthRouter.post("/login", async (c) => {
  try {
    const { email, password } = await c.req.json().catch(() => ({}));
    if (!email || !password) {
      return c.json({ message: "Email et mot de passe requis" }, 400);
    }

    // Cherché par email SEUL (pas is_active = 1 dans la requête) : une
    // suspension arrivée à échéance doit se lever automatiquement ici,
    // avant de décider si le compte est bloqué ou non.
    const volunteer = await c.env.DB.prepare("SELECT * FROM volunteers WHERE email = ?")
      .bind(email.toLowerCase().trim())
      .first();
    if (!volunteer) {
      return c.json({ message: "Identifiants invalides" }, 401);
    }

    if (!volunteer.is_active) {
      const activeSuspension = await c.env.DB.prepare(
        "SELECT * FROM volunteer_sanctions WHERE volunteer_id = ? AND type = 'SUSPENSION' AND status = 'ACTIVE'"
      )
        .bind(volunteer.id)
        .first();

      if (activeSuspension?.suspended_until && new Date(activeSuspension.suspended_until) <= new Date()) {
        // Période de suspension écoulée : réactivation automatique.
        const now = new Date().toISOString();
        await c.env.DB.prepare(
          "UPDATE volunteer_sanctions SET status = 'LIFTED', lifted_at = ?, lift_reason = ?, updated_at = ? WHERE id = ?"
        )
          .bind(now, "Fin de la période de suspension (automatique)", now, activeSuspension.id)
          .run();
        await c.env.DB.prepare("UPDATE volunteers SET is_active = 1, updated_at = ? WHERE id = ?")
          .bind(now, volunteer.id)
          .run();
        volunteer.is_active = 1;
      } else {
        const untilStr = activeSuspension?.suspended_until
          ? ` jusqu'au ${new Date(activeSuspension.suspended_until).toLocaleDateString("fr-FR")}`
          : "";
        return c.json({ message: `Votre compte est suspendu${untilStr}.` }, 403);
      }
    }

    if (!volunteer.password) {
      return c.json(
        { message: "Ce compte n'est pas encore activé — consultez votre email, ou utilisez \"mot de passe oublié\" pour recevoir un nouveau lien." },
        403
      );
    }

    const isMatch = await bcrypt.compare(password, volunteer.password);
    if (!isMatch) {
      return c.json({ message: "Identifiants invalides" }, 401);
    }

    const token = await generateToken(c, volunteer);
    return c.json({ token, volunteer: toPublicVolunteer(volunteer) });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

/* -------------------- Public : demande de lien (mot de passe oublié / jamais activé) -------------------- */
volunteerAuthRouter.post("/request-password-link", async (c) => {
  const genericResponse = { message: "Si un compte existe avec cet email, un lien vient de vous être envoyé." };
  try {
    const { email } = await c.req.json().catch(() => ({}));
    if (!email) return c.json({ message: "Email requis" }, 400);

    const volunteer = await c.env.DB.prepare("SELECT * FROM volunteers WHERE email = ? AND is_active = 1")
      .bind(email.toLowerCase().trim())
      .first();
    if (!volunteer) return c.json(genericResponse);

    await sendSetPasswordLink(c, volunteer, { isNewAccount: !volunteer.password });
    return c.json(genericResponse);
  } catch (error) {
    console.error(error);
    return c.json(genericResponse);
  }
});

/* -------------------- Public : définir le mot de passe (via le lien reçu par email) -------------------- */
volunteerAuthRouter.post("/set-password", async (c) => {
  try {
    const { email, token, newPassword } = await c.req.json().catch(() => ({}));
    if (!email || !token || !newPassword) {
      return c.json({ message: "Champs requis manquants" }, 400);
    }
    if (newPassword.length < 8) {
      return c.json({ message: "Le mot de passe doit contenir au moins 8 caractères" }, 400);
    }

    const tokenHash = await sha256Hex(token);
    const volunteer = await c.env.DB.prepare(
      "SELECT * FROM volunteers WHERE email = ? AND password_reset_token_hash = ? AND password_reset_expires > ?"
    )
      .bind(email.toLowerCase().trim(), tokenHash, new Date().toISOString())
      .first();
    if (!volunteer) {
      return c.json({ message: "Lien invalide ou expiré" }, 400);
    }

    const hashed = await bcrypt.hash(newPassword, 10);
    await c.env.DB.prepare(
      "UPDATE volunteers SET password = ?, password_reset_token_hash = NULL, password_reset_expires = NULL, updated_at = ? WHERE id = ?"
    )
      .bind(hashed, new Date().toISOString(), volunteer.id)
      .run();

    return c.json({ message: "Mot de passe défini avec succès. Vous pouvez vous connecter." });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

/* -------------------- Protégé : profil du volontaire connecté -------------------- */
// NOTE : contrairement au contrôleur Express (#me), ne reconstruit PAS ici
// attachProgramTitles/attestations/activeWarnings (dépendent de tables
// programs/attestations non portées dans cette tâche — hors périmètre, voir
// le brief). Retourne le profil de compte minimal porté par la migration 0026.
volunteerAuthRouter.get("/me", authMiddleware(), async (c) => {
  try {
    const authUser = c.get("user");
    const volunteer = await c.env.DB.prepare(
      "SELECT id, nom, prenom, full_name, email, telephone, is_active, created_at, updated_at FROM volunteers WHERE id = ?"
    )
      .bind(authUser.id)
      .first();
    if (!volunteer) return c.json({ message: "Profil introuvable" }, 404);

    const activeWarningsRes = await c.env.DB.prepare(
      "SELECT id, reason, applied_at FROM volunteer_sanctions WHERE volunteer_id = ? AND type = 'WARNING' AND status = 'ACTIVE' AND acknowledged_at IS NULL"
    )
      .bind(authUser.id)
      .all();
    const activeWarnings = (activeWarningsRes.results || []).map((w) => ({
      _id: w.id,
      id: w.id,
      reason: w.reason,
      appliedAt: w.applied_at,
    }));

    // AJOUTÉ (hors brief initial — volunteer_mission_assignments/volunteer_certificates
    // sont portées par des agents séparés) : le front ("Mon espace") attend
    // profile.programs et profile.attestations non-vides (sinon `.length` sur
    // undefined fait planter le rendu React), voir Dashboard.jsx. Best-effort
    // try/catch, pas de JOIN SQL — même doctrine que le reste de ce portage.
    // Batch des titres de programme (1 requête IN(...) partagée entre programs[] et
    // attestations[], au lieu d'un N+1 par ligne — voir audit D1 2026-12-04).
    async function titlesFor(programIds) {
      const ids = [...new Set(programIds.filter(Boolean))];
      if (ids.length === 0) return new Map();
      try {
        const placeholders = ids.map(() => "?").join(",");
        const { results } = await c.env.DB.prepare(
          `SELECT id, title FROM volunteer_programs WHERE id IN (${placeholders})`
        )
          .bind(...ids)
          .all();
        return new Map(results.map((p) => [p.id, p.title]));
      } catch (e) {
        console.error("⚠️ /me : titres programmes introuvables :", e.message);
        return new Map();
      }
    }

    let programs = [];
    let assignmentsRows = [];
    try {
      const assignmentsRes = await c.env.DB.prepare(
        "SELECT program_id, statut FROM volunteer_mission_assignments WHERE volunteer_id = ?"
      )
        .bind(authUser.id)
        .all();
      assignmentsRows = assignmentsRes.results || [];
    } catch (e) {
      console.error("⚠️ /me : volunteer_mission_assignments indisponible :", e.message);
    }

    let certsRows = [];
    try {
      const certsRes = await c.env.DB.prepare(
        "SELECT id, program_id, volunteer_name FROM volunteer_certificates WHERE volunteer_id = ? AND visible_to_volunteer = 1"
      )
        .bind(authUser.id)
        .all();
      certsRows = certsRes.results || [];
    } catch (e) {
      console.error("⚠️ /me : volunteer_certificates indisponible :", e.message);
    }

    const titleById = await titlesFor([
      ...assignmentsRows.map((a) => a.program_id),
      ...certsRows.map((cert) => cert.program_id),
    ]);

    programs = assignmentsRows.map((a) => ({
      programId: a.program_id,
      programTitle: titleById.get(a.program_id) || null,
      statut: a.statut,
    }));

    // Pointe vers la route /mine/:id/download (voir certificate.routes.js) — contrairement à
    // Express, où fileUrl pointait directement vers un PDF déjà généré sur Cloudinary, ce
    // portage régénère le PDF à la volée à chaque téléchargement. URL absolue : Dashboard.jsx
    // fait un `fetch(fileUrl)` brut (pas via volunteerFetch), donc pas de préfixe
    // PUBLIC_API_BASE côté front — on construit l'URL absolue à partir de l'origine de CETTE
    // requête (le Worker lui-même).
    const attestations = certsRows.map((cert) => ({
      programTitle: titleById.get(cert.program_id) || null,
      fileUrl: `${new URL(c.req.url).origin}/api/certificates/mine/${cert.id}/download`,
      fileName: `${volunteer.prenom} ${volunteer.nom} AMP BENIN.pdf`,
    }));

    return c.json({ ...volunteer, activeWarnings, programs, attestations });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

/* -------------------- Protégé (Mon espace) : marquer un avertissement comme lu -------------------- */
volunteerAuthRouter.post("/warnings/:id/acknowledge", authMiddleware(), async (c) => {
  try {
    const authUser = c.get("user");
    const id = c.req.param("id");

    const sanction = await c.env.DB.prepare(
      "SELECT id FROM volunteer_sanctions WHERE id = ? AND volunteer_id = ? AND type = 'WARNING'"
    )
      .bind(id, authUser.id)
      .first();
    if (!sanction) return c.json({ message: "Avertissement introuvable" }, 404);

    await c.env.DB.prepare("UPDATE volunteer_sanctions SET acknowledged_at = ?, updated_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), new Date().toISOString(), id)
      .run();

    return c.json({ message: "Avertissement marqué comme lu" });
  } catch (error) {
    console.error(error);
    return c.json({ message: "Erreur serveur" }, 500);
  }
});

export { volunteerAuthRouter };
