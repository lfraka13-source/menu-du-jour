// api/photo.js
// Renvoie une photo de plat pour une recherche, avec le crédit du photographe.
// Sources, dans l'ordre :
//   1. Pexels (si PEXELS_API_KEY est renseignée dans Vercel — facultatif)
//   1 bis. Unsplash (si UNSPLASH_ACCESS_KEY est renseignée — photos pro, recommandé)
//   2. Openverse (photos sous licence libre autorisant l'usage commercial, sans clé)
//   3. Wikimedia Commons (photos libres, sans clé)
// La réponse est mise en cache 30 jours par le CDN de Vercel : une même
// recette ne déclenche qu'une recherche, quel que soit le nombre de visiteurs.

const UA = "MenuDuJour/1.0 (https://www.menu-du-jour.com; menu-du-jour@outlook.com)";

function stripHtml(s) {
  return String(s || "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
}

async function fromPexels(q, fr) {
  if (!process.env.PEXELS_API_KEY) return null;
  const url = "https://api.pexels.com/v1/search?per_page=3&orientation=landscape&query=" +
    encodeURIComponent(q) + (fr ? "&locale=fr-FR" : "");
  const r = await fetch(url, { headers: { Authorization: process.env.PEXELS_API_KEY } });
  if (!r.ok) return null;
  const p = ((await r.json()).photos || [])[0];
  return p ? { src: p.src.large || p.src.medium, by: p.photographer, source: "Pexels", link: p.url } : null;
}

async function fromUnsplash(q) {
  const key = process.env.UNSPLASH_ACCESS_KEY;
  if (!key) return null;
  const url = "https://api.unsplash.com/search/photos?per_page=3&orientation=landscape&content_filter=high&query=" +
    encodeURIComponent(q);
  const r = await fetch(url, { headers: { Authorization: "Client-ID " + key, "Accept-Version": "v1" } });
  if (r.status === 403 || r.status === 429) {
    const err = new Error("Quota Unsplash atteint");
    err.rateLimited = true;
    throw err;
  }
  if (!r.ok) return null;
  const p = ((await r.json()).results || [])[0];
  if (!p) return null;
  const utm = "?utm_source=menu_du_jour&utm_medium=referral";
  return {
    src: p.urls.raw + "&w=900&h=560&fit=crop&q=75&auto=format",
    by: p.user && p.user.name,
    source: "Unsplash",
    link: (p.user && p.user.links && p.user.links.html ? p.user.links.html : "https://unsplash.com") + utm,
  };
}

async function fromOpenverse(q) {
  const url = "https://api.openverse.org/v1/images/?page_size=5&license_type=commercial&category=photograph&mature=false&q=" +
    encodeURIComponent(q);
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  if (!r.ok) return null;
  const results = ((await r.json()).results || []).filter((x) => x.url && (!x.width || x.width >= 500));
  const p = results.find((x) => x.width && x.height && x.width >= x.height) || results[0];
  if (!p) return null;
  return {
    src: p.url,
    by: stripHtml(p.creator) || "Auteur inconnu",
    source: "Openverse",
    license: (p.license || "").toUpperCase() + (p.license_version ? " " + p.license_version : ""),
    link: p.foreign_landing_url || "https://openverse.org",
  };
}

async function fromCommons(q) {
  const url = "https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*" +
    "&generator=search&gsrnamespace=6&gsrlimit=6&prop=imageinfo&iiprop=url|extmetadata|size&iiurlwidth=900" +
    "&gsrsearch=" + encodeURIComponent(q + " filetype:bitmap");
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  if (!r.ok) return null;
  const pages = Object.values(((await r.json()).query || {}).pages || {})
    .sort((a, b) => (a.index || 0) - (b.index || 0))
    .map((pg) => (pg.imageinfo || [])[0])
    .filter((ii) => ii && ii.thumburl && /\.(jpe?g|png|webp)$/i.test(ii.url || ""));
  const ii = pages.find((x) => x.width >= x.height) || pages[0];
  if (!ii) return null;
  const meta = ii.extmetadata || {};
  return {
    src: ii.thumburl,
    by: stripHtml(meta.Artist && meta.Artist.value) || "Wikimedia Commons",
    source: "Wikimedia",
    license: stripHtml(meta.LicenseShortName && meta.LicenseShortName.value),
    link: ii.descriptionurl || "https://commons.wikimedia.org",
  };
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Méthode non autorisée" });
  }
  const q = String((req.query && req.query.q) || "").trim().slice(0, 100);
  if (!q) return res.status(400).json({ error: "Recherche manquante" });
  const fr = (req.query && req.query.locale) === "fr-FR";

  // Si la recherche complète ne donne rien, on réessaie avec moins de mots
  // ("scrambled eggs smoked salmon" -> "scrambled eggs smoked" -> "scrambled eggs")
  const words = q.replace(/\bfood\b/gi, "").split(/\s+/).filter(Boolean);
  const queries = [q];
  for (let n = Math.min(words.length - 1, 3); n >= 2; n--) queries.push(words.slice(0, n).join(" "));
  for (const query of [...new Set(queries)]) {
    // Openverse / Wikimedia désactivés : leurs photos ressemblaient trop rarement
    // au plat. Sans photo pro, l'appli affiche la vignette illustrée.
    for (const provider of [() => fromPexels(query, fr), () => fromUnsplash(query)]) {
      try {
        const photo = await provider();
        if (photo && photo.src) {
          res.setHeader("Cache-Control", "public, s-maxage=2592000, stale-while-revalidate=86400");
          return res.status(200).json(photo);
        }
      } catch (e) {
        console.error("Source photo en échec :", e.message);
        if (e.rateLimited) {
          // Quota dépassé : on ne met pas l'échec en cache, on réessaiera plus tard
          res.setHeader("Cache-Control", "no-store");
          return res.status(503).json({ error: "Quota photos atteint, réessaie plus tard" });
        }
      }
    }
  }
  res.setHeader("Cache-Control", "public, s-maxage=3600");
  return res.status(404).json({ error: "Aucune photo" });
}
