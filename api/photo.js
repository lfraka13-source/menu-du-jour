// api/photo.js
// Renvoie une photo de plat (banque d'images gratuite Pexels) pour une recherche.
// La clé reste côté serveur : tous les visiteurs voient les photos, sans rien configurer.
//
// Variable d'environnement (Vercel > Settings > Environment Variables) :
//   PEXELS_API_KEY  (gratuite sur https://www.pexels.com/api/)
//
// Réponse mise en cache 30 jours par le CDN de Vercel : une même recette ne
// déclenche qu'une seule recherche Pexels, quel que soit le nombre de visiteurs.

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Méthode non autorisée" });
  }
  if (!process.env.PEXELS_API_KEY) {
    return res.status(503).json({ error: "Photos pas encore activées" });
  }

  const q = String((req.query && req.query.q) || "").trim().slice(0, 100);
  if (!q) return res.status(400).json({ error: "Recherche manquante" });
  const locale = (req.query && req.query.locale) === "fr-FR" ? "&locale=fr-FR" : "";

  try {
    const url =
      "https://api.pexels.com/v1/search?per_page=5&orientation=landscape&size=medium&query=" +
      encodeURIComponent(q) + locale;
    const r = await fetch(url, { headers: { Authorization: process.env.PEXELS_API_KEY } });
    if (!r.ok) return res.status(502).json({ error: "Pexels indisponible" });
    const data = await r.json();
    const photo = (data.photos || [])[0];
    if (!photo) {
      res.setHeader("Cache-Control", "public, s-maxage=86400");
      return res.status(404).json({ error: "Aucune photo" });
    }
    res.setHeader("Cache-Control", "public, s-maxage=2592000, stale-while-revalidate=86400");
    return res.status(200).json({
      src: photo.src.large || photo.src.medium,
      by: photo.photographer,
      link: photo.url,
    });
  } catch (e) {
    console.error("Erreur photo :", e);
    return res.status(500).json({ error: "Erreur photo" });
  }
}
