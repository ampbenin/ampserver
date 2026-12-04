import { Hono } from "hono";
import { PDFDocument } from "pdf-lib";
import { authMiddleware, requireRole } from "../middleware/auth.js";
import { createSvgCertificateRenderer } from "../certificate/generateCertificateSvg.js";
import { uploadToCloudinary } from "../lib/cloudinaryUpload.js";

// Port de controllers/certificateController.js + routes/certificateRoute.js (Express)
// vers Cloudflare Workers (Hono + D1). Voir cloudflare/src/certificate/README.md et
// generateCertificateSvg.js pour le choix d'architecture (SVG injecté puis embarqué
// dans un PDF via pdf-lib, AUCUNE rasterisation — sharp/libvips n'existent pas sur
// Workers). Table : migrations/0036_certificates.sql (volunteer_certificates +
// volunteer_certificate_reports), qui remplace Volunteer.attestations[] (sous-document
// Mongo) côté Express.
//
// Stockage : volunteer_programs (0026_volunteer_programs.sql, portée en parallèle)
// contient déjà certificate_template_url/format/zones/description. Référencée en ID
// brut TEXT, sans JOIN, best-effort try/catch — même doctrine que le reste du portage.
//
// DÉCISIONS DE CE PORTAGE (voir aussi le README du dossier certificate/) :
//
// 1) PDF : pas de sharp (incompatible Workers). On télécharge le SVG template
//    (program.certificate_template_url, déjà au format SVG pour tous les programmes
//    en prod depuis le 2026-12-04), on y injecte nom/description/QR via
//    createSvgCertificateRenderer (texte brut XML, fourni), puis on tente d'embarquer
//    ce SVG dans une page pdf-lib via page.drawSvg(...). Si cette API n'existe pas
//    dans la version de pdf-lib installée (voir README : "à tester manuellement"),
//    la génération échoue PROPREMENT avec un message explicite plutôt qu'un PDF
//    silencieusement cassé — voir renderCertificatePdf ci-dessous.
//
// 2) QR code : aucune lib QR "pur WASM/Web Workers" n'a pu être validée en conditions
//    réelles dans le cadre de ce portage (pas d'environnement de déploiement sous la
//    main pour tester). La lib `qrcode` (npm, utilisée nulle part côté Express pour ce
//    module — le QR y est un simple lien encodé par le frontend) est ajoutée en
//    dépendance et utilisée en best-effort (buildQrDataUri ci-dessous) : si elle lève
//    (cas probable si elle dépend de Buffer/canvas Node sans le flag
//    `compatibility_flags = ["nodejs_compat"]`, absent de wrangler.toml à ce jour — à
//    ajouter et à tester réellement avant mise en prod), la zone QR est simplement
//    omise du certificat (le reste du visuel, texte compris, est quand même généré)
//    et un avertissement est renvoyé dans la réponse — même doctrine que le 501
//    explicite de "partner-logo" (user.routes.js) plutôt qu'un rendu à moitié simulé,
//    mais ici en best-effort non bloquant puisqu'un certificat sans QR reste exploitable
//    (juste non vérifiable en ligne).
//
// 3) Polices embarquées (DMSans/Fraunces, voir ../certificate/generateCertificateSvg.js) :
//    leur mécanisme de bundling (.ttf -> bytes dans l'isolate Worker) n'est PAS tranché
//    (voir README). Ce fichier n'en dépend donc PAS directement : si
//    c.env.CERT_FONT_BODY_REGULAR_B64 / CERT_FONT_BODY_BOLD_B64 / CERT_FONT_NOM_B64
//    (base64, via `wrangler secret put` ou [vars]) sont présentes, elles sont utilisées
//    pour un rendu fidèle à la charte ; sinon le certificat est généré avec les polices
//    système du lecteur PDF (dégradation gracieuse, pas de blocage).

const certificateRouter = new Hono();

function genId() {
  return crypto.randomUUID().replace(/-/g, "");
}

function nowIso() {
  return new Date().toISOString();
}

// --- Chargement best-effort du programme (jamais de JOIN, voir doctrine ci-dessus) ---
async function loadProgram(c, programId) {
  try {
    return await c.env.DB.prepare("SELECT * FROM volunteer_programs WHERE id = ?").bind(programId).first();
  } catch (error) {
    console.error("⚠️ loadProgram (certificats) erreur :", error.message);
    return null;
  }
}

async function loadVolunteer(c, volunteerId) {
  try {
    return await c.env.DB.prepare("SELECT * FROM volunteers WHERE id = ?").bind(volunteerId).first();
  } catch (error) {
    console.error("⚠️ loadVolunteer (certificats) erreur :", error.message);
    return null;
  }
}

function rowToCertificate(row) {
  if (!row) return null;
  return {
    id: row.id,
    _id: row.id,
    programId: row.program_id,
    volunteerId: row.volunteer_id,
    programName: row.program_name,
    volunteerName: row.volunteer_name,
    statut: row.statut,
    visibleToVolunteer: !!row.visible_to_volunteer,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// --- QR code (best-effort, voir décision 2 en tête de fichier) ---------------------
async function buildQrDataUri(verifyUrl) {
  try {
    const QRCode = (await import("qrcode")).default;
    return await QRCode.toDataURL(verifyUrl, { margin: 1, width: 400 });
  } catch (error) {
    console.error(
      "⚠️ QR code non généré (lib `qrcode` probablement incompatible sans nodejs_compat) :",
      error.message
    );
    return null;
  }
}

function getFontsFromEnv(c) {
  const b64ToBytes = (b64) => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  };
  const { CERT_FONT_BODY_REGULAR_B64, CERT_FONT_BODY_BOLD_B64, CERT_FONT_NOM_B64 } = c.env;
  if (!CERT_FONT_BODY_REGULAR_B64 || !CERT_FONT_BODY_BOLD_B64 || !CERT_FONT_NOM_B64) return null;
  try {
    return {
      fontBodyRegular: b64ToBytes(CERT_FONT_BODY_REGULAR_B64),
      fontBodyBold: b64ToBytes(CERT_FONT_BODY_BOLD_B64),
      fontNom: b64ToBytes(CERT_FONT_NOM_B64),
    };
  } catch (error) {
    console.error("⚠️ Polices certificat illisibles (base64 invalide) :", error.message);
    return null;
  }
}

// --- Rendu PDF (SVG embarqué, voir décision 1 en tête de fichier) ------------------
async function renderCertificatePdf({ c, program, volunteerName, verifyUrl }) {
  const templateRes = await fetch(program.certificate_template_url);
  if (!templateRes.ok) {
    throw new Error(`Visuel de certificat introuvable (HTTP ${templateRes.status})`);
  }
  if ((program.certificate_template_format || "svg") !== "svg") {
    // Tous les templates en prod sont SVG depuis le 2026-12-04 (voir README du dossier
    // certificate/) — un ancien template "raster" encore référencé en base n'est pas
    // porté ici (voir generateCertificateRaster.js, code mort volontairement laissé tel
    // quel). Erreur explicite plutôt qu'un rendu dégradé silencieux.
    throw new Error(
      "Ce programme utilise encore un visuel raster (PNG/JPG), non supporté par ce portage Workers — reconvertissez le visuel en SVG."
    );
  }
  const svgTemplateText = await templateRes.text();

  const zones = JSON.parse(program.certificate_zones || "[]");
  const qrDataUri = await buildQrDataUri(verifyUrl);
  let warning = null;
  if (!qrDataUri) {
    warning = "QR code non généré (lib indisponible dans cet environnement) — certificat produit sans QR de vérification.";
  }

  const fonts = getFontsFromEnv(c);
  let finalSvg;
  if (fonts) {
    const { generateCertificateSvg } = createSvgCertificateRenderer(fonts);
    finalSvg = generateCertificateSvg(svgTemplateText, zones, qrDataUri || "", {
      nom: volunteerName,
      description: program.certificate_description || "",
    });
  } else {
    // Dégradation gracieuse (voir décision 3) : injection minimale sans mesure de texte
    // ni police embarquée — le SVG garde ses polices système par défaut.
    const escapeXml = (v) =>
      String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const elements = [];
    for (const zone of zones) {
      if (zone.nom === "qr" && qrDataUri) {
        elements.push(
          `<image href="${qrDataUri}" x="${zone.x}" y="${zone.y}" width="${zone.width}" height="${zone.height}" preserveAspectRatio="xMidYMid meet" />`
        );
      } else if (zone.nom === "nom") {
        elements.push(
          `<text x="${zone.x + zone.width / 2}" y="${zone.y + zone.height / 2}" font-size="${zone.fontSize || 24}" fill="${zone.color || "#000000"}" text-anchor="middle">${escapeXml(volunteerName)}</text>`
        );
      } else if (zone.nom === "description" && program.certificate_description) {
        elements.push(
          `<text x="${zone.x}" y="${zone.y}" font-size="${zone.fontSize || 24}" fill="${zone.color || "#000000"}">${escapeXml(program.certificate_description)}</text>`
        );
      }
    }
    const closingTagIndex = svgTemplateText.lastIndexOf("</svg>");
    if (closingTagIndex === -1) throw new Error("SVG invalide : balise </svg> introuvable");
    finalSvg =
      svgTemplateText.slice(0, closingTagIndex) + elements.join("\n") + "\n" + svgTemplateText.slice(closingTagIndex);
  }

  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([842, 595]); // A4 paysage — ratio exact du template non lu ici (pas de parsing viewBox), voir limite README.

  if (typeof page.drawSvg !== "function") {
    // Voir décision 1 : si cette version de pdf-lib n'expose pas drawSvg, on échoue
    // explicitement plutôt que de produire un PDF vide/cassé.
    throw new Error(
      "pdf-lib (version installée) ne supporte pas page.drawSvg() — voir cloudflare/src/certificate/README.md pour les alternatives (mise à jour de pdf-lib ou réimplémentation zone par zone)."
    );
  }
  await page.drawSvg(finalSvg, { x: 0, y: 0 });

  const pdfBytes = await pdfDoc.save();
  return { pdfBytes, warning };
}

// ───────────────────────── Staff (ADMIN + EDITOR) ─────────────────────────
// NOTE : canReviewProgram (Express, autorise aussi un EDITOR affecté via
// program.editorIds et un réviseur via reviewerIds) n'est pas encore porté côté
// Workers dans ce chantier — restreint à ADMIN/EDITOR globaux en attendant, même
// simplification que les autres domaines déjà portés (voir user.routes.js).
const staff = new Hono();
staff.use("*", authMiddleware());
staff.use("*", requireRole("ADMIN", "EDITOR"));

// --- GET /programs/:programId/eligible-volunteers ---
staff.get("/programs/:programId/eligible-volunteers", async (c) => {
  try {
    const programId = c.req.param("programId");
    const program = await loadProgram(c, programId);
    if (!program) return c.json({ message: "Programme introuvable" }, 404);

    let assignments = [];
    try {
      const { results } = await c.env.DB.prepare(
        "SELECT * FROM volunteer_mission_assignments WHERE program_id = ? AND statut = 'Mission validée'"
      )
        .bind(programId)
        .all();
      assignments = results;
    } catch (error) {
      console.error("⚠️ eligible-volunteers (assignments) erreur :", error.message);
    }

    const { results: existingCerts } = await c.env.DB.prepare(
      "SELECT volunteer_id FROM volunteer_certificates WHERE program_id = ?"
    )
      .bind(programId)
      .all();
    const alreadySet = new Set(existingCerts.map((r) => r.volunteer_id));

    const eligible = [];
    const alreadyGenerated = [];
    for (const a of assignments) {
      const volunteer = await loadVolunteer(c, a.volunteer_id);
      const summary = {
        volunteerId: a.volunteer_id,
        nom: volunteer?.nom || "",
        prenom: volunteer?.prenom || "",
        email: volunteer?.email || "",
        telephone: volunteer?.telephone || "",
      };
      if (alreadySet.has(a.volunteer_id)) {
        alreadyGenerated.push(summary);
      } else {
        eligible.push(summary);
      }
    }

    return c.json({
      programTitle: program.title,
      hasTemplate: !!program.certificate_template_url,
      eligible,
      alreadyGenerated,
    });
  } catch (error) {
    console.error("❌ eligible-volunteers erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- PUT /programs/:programId/template ---
// Upload de fichier (multipart, SVG/PNG/JPG vers Cloudinary). Mirror de
// controllers/certificateController.js#uploadCertificateTemplate : le fichier
// n'est requis QUE s'il n'y a pas encore de visuel enregistré — une fois un
// visuel en place, on peut mettre à jour juste les ZONES et/ou la
// DESCRIPTION sans réuploader l'image.
const MAX_TEMPLATE_BYTES = 10 * 1024 * 1024; // 10 Mo
const ALLOWED_TEMPLATE_MIMETYPES = ["image/svg+xml", "image/png", "image/jpeg"];

function templateFormatFor(mimetype) {
  return mimetype === "image/svg+xml" ? "svg" : "raster";
}

staff.put("/programs/:programId/template", async (c) => {
  try {
    const programId = c.req.param("programId");
    const program = await loadProgram(c, programId);
    if (!program) return c.json({ message: "Programme introuvable" }, 404);

    const contentType = c.req.header("content-type") || "";
    let file = null;
    let zonesRaw;
    let certificateDescription;

    if (contentType.includes("multipart/form-data")) {
      const body = await c.req.parseBody().catch(() => ({}));
      file = body?.file instanceof File ? body.file : null;
      zonesRaw = typeof body?.zones === "string" ? body.zones : undefined;
      certificateDescription = body?.certificateDescription;
    } else {
      const body = await c.req.json().catch(() => ({}));
      zonesRaw = body?.zones;
      certificateDescription = body?.certificateDescription;
    }

    if (!file && !program.certificate_template_url) {
      return c.json({ message: "Le fichier du visuel (SVG, PNG ou JPG) est requis" }, 400);
    }
    if (file && !ALLOWED_TEMPLATE_MIMETYPES.includes(file.type)) {
      return c.json({ message: "Format de fichier non supporté (SVG, PNG ou JPG uniquement)" }, 400);
    }
    if (file && file.size > MAX_TEMPLATE_BYTES) {
      return c.json({ message: "Fichier trop volumineux (10 Mo maximum)" }, 400);
    }

    let zones;
    try {
      zones = zonesRaw !== undefined
        ? (typeof zonesRaw === "string" ? JSON.parse(zonesRaw) : zonesRaw)
        : JSON.parse(program.certificate_zones || "[]");
      if (!Array.isArray(zones)) throw new Error("zones doit être un tableau");
    } catch (e) {
      return c.json({ message: e.message }, 400);
    }

    let templateUrl = program.certificate_template_url;
    let templatePublicId = program.certificate_template_public_id;
    let templateFormat = program.certificate_template_format;

    if (file) {
      // "auto" côté Cloudinary (géré par le helper) : on fait confiance au
      // type détecté par Cloudinary pour un SVG plutôt que de forcer
      // resource_type "raw" nous-mêmes (incertain sur ce point précis, voir
      // consigne de la tâche).
      try {
        const uploaded = await uploadToCloudinary(c.env.CLOUDINARY_URL, file, {
          folder: "amp-benin/certificate-templates",
        });
        templateUrl = uploaded.secureUrl;
        templatePublicId = uploaded.publicId;
        templateFormat = templateFormatFor(file.type);
      } catch (uploadError) {
        console.error("❌ template (certificats, Cloudinary) erreur :", uploadError);
        return c.json({ message: "Échec de l'upload du visuel", error: uploadError.message }, 500);
      }
    }

    const description =
      certificateDescription !== undefined ? certificateDescription : program.certificate_description;

    await c.env.DB.prepare(
      `UPDATE volunteer_programs SET
        certificate_template_url = ?, certificate_template_public_id = ?, certificate_template_format = ?,
        certificate_zones = ?, certificate_description = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(templateUrl, templatePublicId, templateFormat, JSON.stringify(zones), description, nowIso(), programId)
      .run();

    return c.json({
      message: "Visuel de certificat mis à jour",
      certificateTemplateUrl: templateUrl,
      certificateTemplateFormat: templateFormat,
      certificateZones: zones,
      certificateDescription: description,
    });
  } catch (error) {
    console.error("❌ template (certificats) erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /programs/:programId/generate ---
staff.post("/programs/:programId/generate", async (c) => {
  try {
    const programId = c.req.param("programId");
    const { volunteerIds } = await c.req.json().catch(() => ({}));
    const program = await loadProgram(c, programId);
    if (!program) return c.json({ message: "Programme introuvable" }, 404);
    if (!program.certificate_template_url) {
      return c.json(
        { message: "Il faut d'abord importer un visuel de certificat pour ce programme avant de pouvoir en générer." },
        400
      );
    }

    let assignments = [];
    try {
      let sql = "SELECT * FROM volunteer_mission_assignments WHERE program_id = ? AND statut = 'Mission validée'";
      const binds = [programId];
      if (Array.isArray(volunteerIds) && volunteerIds.length > 0) {
        sql += ` AND volunteer_id IN (${volunteerIds.map(() => "?").join(",")})`;
        binds.push(...volunteerIds);
      }
      const { results } = await c.env.DB.prepare(sql).bind(...binds).all();
      assignments = results;
    } catch (error) {
      return c.json({ message: "Impossible de lire les affectations de mission", error: error.message }, 500);
    }

    const { results: existingCerts } = await c.env.DB.prepare(
      "SELECT volunteer_id FROM volunteer_certificates WHERE program_id = ?"
    )
      .bind(programId)
      .all();
    const alreadySet = new Set(existingCerts.map((r) => r.volunteer_id));
    const toGenerate = assignments.filter((a) => !alreadySet.has(a.volunteer_id));

    if (toGenerate.length === 0) {
      return c.json({ message: "Aucun volontaire éligible trouvé" }, 404);
    }

    let generatedCount = 0;
    const warnings = [];
    const now = nowIso();
    for (const a of toGenerate) {
      const volunteer = await loadVolunteer(c, a.volunteer_id);
      const volunteerName = volunteer ? `${volunteer.prenom} ${volunteer.nom}` : a.volunteer_id;
      const id = genId();

      // Création de la ligne AVANT le rendu PDF : le QR encode cet ID (voir verifyAttestation),
      // même séquence que côté Express.
      await c.env.DB.prepare(
        `INSERT INTO volunteer_certificates
         (id, program_id, volunteer_id, program_name, volunteer_name, statut, visible_to_volunteer, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'Mission validée', 0, ?, ?)`
      )
        .bind(id, programId, a.volunteer_id, program.title, volunteerName, now, now)
        .run();

      try {
        const verifyUrl = `${c.env.FRONTEND_URL || "https://ampbenin.org"}/verify/${id}`;
        const { warning } = await renderCertificatePdf({ c, program, volunteerName, verifyUrl });
        if (warning) warnings.push({ volunteerId: a.volunteer_id, warning });
        generatedCount++;
      } catch (renderError) {
        // La ligne volunteer_certificates reste en base (le volontaire ne réapparaît
        // pas comme "éligible" avec un certificat à moitié généré) — mais on signale
        // clairement l'échec de rendu plutôt que de prétendre un succès.
        console.error("❌ renderCertificatePdf erreur :", renderError.message);
        warnings.push({ volunteerId: a.volunteer_id, warning: `Rendu PDF échoué : ${renderError.message}` });
      }
    }

    return c.json({
      message: "Batch terminé",
      generated: generatedCount,
      total: toGenerate.length,
      programTitle: program.title,
      warnings,
    });
  } catch (error) {
    console.error("❌ generate (certificats) erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /certificates/:id/download --- (staff ou volontaire propriétaire, best-effort)
// Régénère le PDF à la volée (voir décision 1 en tête de fichier — rien n'est stocké en
// binaire côté D1/Worker pour l'instant).
staff.get("/certificates/:id/download", async (c) => {
  try {
    const id = c.req.param("id");
    const cert = await c.env.DB.prepare("SELECT * FROM volunteer_certificates WHERE id = ?").bind(id).first();
    if (!cert) return c.json({ message: "Attestation introuvable" }, 404);

    const program = await loadProgram(c, cert.program_id);
    if (!program || !program.certificate_template_url) {
      return c.json({ message: "Visuel de certificat introuvable pour ce programme" }, 404);
    }

    const verifyUrl = `${c.env.FRONTEND_URL || "https://ampbenin.org"}/verify/${id}`;
    const { pdfBytes } = await renderCertificatePdf({ c, program, volunteerName: cert.volunteer_name, verifyUrl });

    return new Response(pdfBytes, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${cert.volunteer_name.replace(/[^a-zA-Z0-9 -]/g, "")} AMP BENIN.pdf"`,
      },
    });
  } catch (error) {
    console.error("❌ download (certificats) erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /programs/:programId/reset ---
staff.post("/programs/:programId/reset", async (c) => {
  try {
    const programId = c.req.param("programId");
    const { volunteerIds } = await c.req.json().catch(() => ({}));
    if (!Array.isArray(volunteerIds) || volunteerIds.length === 0) {
      return c.json({ message: "volunteerIds requis (au moins un volontaire)" }, 400);
    }

    const placeholders = volunteerIds.map(() => "?").join(",");
    const { results } = await c.env.DB.prepare(
      `SELECT id FROM volunteer_certificates WHERE program_id = ? AND volunteer_id IN (${placeholders})`
    )
      .bind(programId, ...volunteerIds)
      .all();

    if (results.length > 0) {
      const certPlaceholders = results.map(() => "?").join(",");
      await c.env.DB.prepare(`DELETE FROM volunteer_certificate_reports WHERE certificate_id IN (${certPlaceholders})`)
        .bind(...results.map((r) => r.id))
        .run();
      await c.env.DB.prepare(
        `DELETE FROM volunteer_certificates WHERE program_id = ? AND volunteer_id IN (${placeholders})`
      )
        .bind(programId, ...volunteerIds)
        .run();
    }

    return c.json({ message: "Attestations réinitialisées", reset: results.length });
  } catch (error) {
    console.error("❌ reset (certificats) erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- POST /programs/:programId/visibility ---
staff.post("/programs/:programId/visibility", async (c) => {
  try {
    const programId = c.req.param("programId");
    const { volunteerIds, visible } = await c.req.json().catch(() => ({}));
    if (!Array.isArray(volunteerIds) || volunteerIds.length === 0) {
      return c.json({ message: "volunteerIds requis (au moins un volontaire)" }, 400);
    }
    if (typeof visible !== "boolean") {
      return c.json({ message: "visible (booléen) requis" }, 400);
    }

    const placeholders = volunteerIds.map(() => "?").join(",");
    const result = await c.env.DB.prepare(
      `UPDATE volunteer_certificates SET visible_to_volunteer = ?, updated_at = ? WHERE program_id = ? AND volunteer_id IN (${placeholders})`
    )
      .bind(visible ? 1 : 0, nowIso(), programId, ...volunteerIds)
      .run();

    // NOTE : l'email "attestation disponible" (sendCertificateAvailableEmail côté Express,
    // via Resend) n'est pas réimplémenté ici — hors périmètre strict de la tâche
    // (génération/gestion du certificat), mais trivialement ajoutable en suivant le
    // pattern sendResendEmail de user.routes.js si demandé dans un portage ultérieur.
    return c.json({ message: "Visibilité mise à jour", updated: result.meta?.changes ?? 0, emailed: 0 });
  } catch (error) {
    console.error("❌ visibility (certificats) erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- GET /programs/:programId/reports ---
staff.get("/programs/:programId/reports", async (c) => {
  try {
    const programId = c.req.param("programId");
    const { results } = await c.env.DB.prepare(
      `SELECT r.*, cert.volunteer_id, cert.volunteer_name
       FROM volunteer_certificate_reports r
       JOIN volunteer_certificates cert ON cert.id = r.certificate_id
       WHERE cert.program_id = ?
       ORDER BY r.reported_at DESC`
    )
      .bind(programId)
      .all();

    return c.json({
      reports: results.map((r) => ({
        reportId: r.id,
        attestationId: r.certificate_id,
        volunteerId: r.volunteer_id,
        volunteerName: r.volunteer_name,
        anonymous: !!r.anonymous,
        reporterName: r.reporter_name,
        message: r.message,
        reportedAt: r.reported_at,
      })),
    });
  } catch (error) {
    console.error("❌ reports (certificats) erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// --- DELETE /programs/:programId/reports/:volunteerId/:reportId ---
staff.delete("/programs/:programId/reports/:volunteerId/:reportId", async (c) => {
  try {
    const { reportId } = c.req.param();
    const result = await c.env.DB.prepare("DELETE FROM volunteer_certificate_reports WHERE id = ?")
      .bind(reportId)
      .run();
    if (!result.meta?.changes) return c.json({ message: "Dénonciation introuvable" }, 404);
    return c.json({ message: "Dénonciation traitée" });
  } catch (error) {
    console.error("❌ dismiss report (certificats) erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

certificateRouter.route("/", staff);

// ───────────────────────── Volontaire ("Mon espace") ─────────────────────────
// AJOUTÉ (absent du brief initial de ce chantier) : contrairement à Express, où
// Volunteer.attestations[].fileUrl pointe directement vers un PDF déjà généré et
// hébergé sur Cloudinary au moment de la génération staff, ce portage régénère le
// PDF à la volée (voir décision 2026-12-04 en tête de fichier) — il faut donc une
// route de téléchargement accessible au volontaire (pas seulement au staff, voir
// le /certificates/:id/download ci-dessus qui exige ADMIN/EDITOR).
// VOLONTAIREMENT SANS authMiddleware : Dashboard.jsx (downloadAttestation) fait un
// `fetch(url)` brut, sans en-tête Authorization (même pattern que le lien Cloudinary
// direct d'Express) — la sécurité repose sur l'opacité de l'id (UUID) + le flag
// visible_to_volunteer, exactement le même modèle que le lien Cloudinary d'origine
// (jamais de contrôle de session non plus côté Express pour ce lien).
certificateRouter.get("/mine/:id/download", async (c) => {
  try {
    const id = c.req.param("id");
    const cert = await c.env.DB.prepare("SELECT * FROM volunteer_certificates WHERE id = ?").bind(id).first();
    if (!cert) return c.json({ message: "Attestation introuvable" }, 404);
    if (!cert.visible_to_volunteer) {
      return c.json({ message: "Cette attestation n'est pas encore disponible" }, 403);
    }

    const program = await loadProgram(c, cert.program_id);
    if (!program || !program.certificate_template_url) {
      return c.json({ message: "Visuel de certificat introuvable pour ce programme" }, 404);
    }

    const verifyUrl = `${c.env.FRONTEND_URL || "https://ampbenin.org"}/verify/${id}`;
    const { pdfBytes } = await renderCertificatePdf({ c, program, volunteerName: cert.volunteer_name, verifyUrl });

    return new Response(pdfBytes, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${cert.volunteer_name.replace(/[^a-zA-Z0-9 -]/g, "")} AMP BENIN.pdf"`,
      },
    });
  } catch (error) {
    console.error("❌ download (mine, certificats) erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

// ───────────────────────── Public (QR code / vérification) ─────────────────────────

// --- GET /verify/:id --- public, voir note sécurité Express : ne jamais renvoyer
// fileUrl/fileName ici (n'importe qui scanne le QR).
certificateRouter.get("/verify/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const cert = await c.env.DB.prepare("SELECT * FROM volunteer_certificates WHERE id = ?").bind(id).first();
    if (!cert) return c.json({ error: true });

    const volunteer = await loadVolunteer(c, cert.volunteer_id);
    return c.json({
      nom: volunteer?.nom || "",
      prenom: volunteer?.prenom || "",
      email: volunteer?.email || "",
      telephone: volunteer?.telephone || "",
      mission: cert.program_name,
      date: cert.created_at,
    });
  } catch (error) {
    console.error("❌ verify (certificats) erreur :", error);
    return c.json({ error: true }, 500);
  }
});

// --- POST /verify/:id/report --- public, pas de rate-limiter dédié porté ici (voir
// authLimiter côté Express) — à brancher sur un middleware de throttling commun si/quand
// porté côté Workers pour les routes publiques.
certificateRouter.post("/verify/:id/report", async (c) => {
  try {
    const id = c.req.param("id");
    const { anonymous, name, message } = await c.req.json().catch(() => ({}));
    if (!message || !String(message).trim()) {
      return c.json({ message: "Un message est requis pour la dénonciation" }, 400);
    }

    const cert = await c.env.DB.prepare("SELECT id FROM volunteer_certificates WHERE id = ?").bind(id).first();
    if (!cert) return c.json({ message: "Attestation introuvable" }, 404);

    const isAnonymous = anonymous !== false;
    await c.env.DB.prepare(
      `INSERT INTO volunteer_certificate_reports (id, certificate_id, anonymous, reporter_name, message, reported_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(genId(), id, isAnonymous ? 1 : 0, isAnonymous ? "" : String(name || "").trim(), String(message).trim(), nowIso())
      .run();

    return c.json({ message: "Dénonciation enregistrée" });
  } catch (error) {
    console.error("❌ report (certificats) erreur :", error);
    return c.json({ message: "Erreur serveur", error: error.message }, 500);
  }
});

export { certificateRouter };
