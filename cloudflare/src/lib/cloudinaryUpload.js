// Upload binaire vers Cloudinary depuis un Worker (pas de SDK Node `cloudinary`
// utilisable ici : pas de `fs`, API Node-only). Implémentation directe de
// l'API HTTP "Upload" de Cloudinary (https://cloudinary.com/documentation/upload_images#authenticated_requests),
// signée avec SHA-1 via `crypto.subtle` (disponible nativement dans les Workers).
//
// `c.env.CLOUDINARY_URL` attendu au format `cloudinary://<api_key>:<api_secret>@<cloud_name>`
// (même valeur que côté Express, copiée telle quelle depuis `.env`).

function parseCloudinaryUrl(cloudinaryUrl) {
  // cloudinary://<api_key>:<api_secret>@<cloud_name>
  const match = /^cloudinary:\/\/([^:]+):([^@]+)@(.+)$/.exec(cloudinaryUrl || "");
  if (!match) {
    throw new Error("CLOUDINARY_URL manquant ou mal formé");
  }
  const [, apiKey, apiSecret, cloudName] = match;
  return { apiKey, apiSecret, cloudName };
}

async function sha1Hex(input) {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-1", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Upload un fichier binaire (depuis une requête multipart) vers Cloudinary.
 * @param {string} cloudinaryUrl - c.env.CLOUDINARY_URL
 * @param {Blob|File} file - le fichier reçu (ex: via `(await c.req.parseBody()).file`)
 * @param {{ folder?: string, publicId?: string }} [opts]
 * @returns {Promise<{ secureUrl: string, publicId: string, format: string, resourceType: string }>}
 */
export async function uploadToCloudinary(cloudinaryUrl, file, opts = {}) {
  const { apiKey, apiSecret, cloudName } = parseCloudinaryUrl(cloudinaryUrl);
  const timestamp = Math.floor(Date.now() / 1000);

  const paramsToSign = { timestamp };
  if (opts.folder) paramsToSign.folder = opts.folder;
  if (opts.publicId) paramsToSign.public_id = opts.publicId;

  // Cloudinary exige les paramètres signés triés par clé, format `key=value&key=value`.
  const toSign = Object.keys(paramsToSign)
    .sort()
    .map((k) => `${k}=${paramsToSign[k]}`)
    .join("&");
  const signature = await sha1Hex(`${toSign}${apiSecret}`);

  const form = new FormData();
  form.append("file", file);
  form.append("api_key", apiKey);
  form.append("timestamp", String(timestamp));
  form.append("signature", signature);
  if (opts.folder) form.append("folder", opts.folder);
  if (opts.publicId) form.append("public_id", opts.publicId);

  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/auto/upload`, {
    method: "POST",
    body: form,
  });

  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.secure_url) {
    throw new Error(`Échec upload Cloudinary: ${res.status} ${json?.error?.message || ""}`.trim());
  }

  return {
    secureUrl: json.secure_url,
    publicId: json.public_id,
    format: json.format,
    resourceType: json.resource_type,
  };
}
