// api/ia.js
// Fonctions IA de l'onglet "Mon frigo" (abonnés et période d'essai uniquement) :
//   - action "photo"   : reconnaît les aliments sur une photo de frigo / placard
//   - action "recette" : invente une recette avec ce que l'utilisateur a déjà,
//                        en respectant son profil alimentaire
//
// Variable d'environnement nécessaire (Vercel > Settings > Environment Variables) :
//   ANTHROPIC_API_KEY  (Claude Console > API Keys)
// Facultatif : IA_DAILY_LIMIT (nombre d'appels par utilisateur et par jour, défaut 20)
//
// Tant que ANTHROPIC_API_KEY n'est pas renseignée, l'endpoint répond 503 et
// l'appli affiche "Les fonctions IA arrivent très bientôt".

const MODEL = "claude-haiku-5-5";
// Photos : modèle plus fort, bien meilleur pour lire un frigo plein (≈ 1 centime la photo).
const PHOTO_MODEL = process.env.IA_PHOTO_MODEL || "claude-sonnet-5-5";
const DAILY_LIMIT = Number(process.env.IA_DAILY_LIMIT || 20);
const MAX_IMAGE_BASE64 = 3_000_000; // ~2,2 Mo d'image

// Compteur approximatif (mémoire de l'instance serveur) : limite les abus,
// sans être une garantie stricte puisque Vercel peut lancer plusieurs instances.
const usage = new Map();
function overLimit(userId) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${userId}|${day}`;
  const n = (usage.get(key) || 0) + 1;
  usage.set(key, n);
  if (usage.size > 5000) usage.clear();
  return n > DAILY_LIMIT;
}

async function getSupabaseUser(accessToken) {
  const res = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: process.env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${accessToken}`,
    },
  });
  if (!res.ok) return null;
  return res.json();
}

// Même règle que l'appli : abonnement "actif" ou compte créé il y a moins de 7 jours.
async function hasAccess(user) {
  try {
    const url =
      `${process.env.SUPABASE_URL}/rest/v1/abonnements` +
      `?select=statut&user_id=eq.${encodeURIComponent(user.id)}&limit=1`;
    const res = await fetch(url, {
      headers: {
        apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      },
    });
    if (res.ok) {
      const rows = await res.json();
      if (rows[0] && rows[0].statut === "actif") return true;
    }
  } catch (e) {
    console.error("Vérification abonnement :", e);
  }
  // L'essai gratuit passe désormais par Stripe (statut "actif" pendant l'essai)
  return false;
}

function cleanList(list, max, maxLen) {
  if (!Array.isArray(list)) return [];
  return list
    .map((x) => String(x || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, maxLen))
    .filter(Boolean)
    .slice(0, max);
}

// Appel à Claude avec un "outil" forcé : la réponse arrive toujours en JSON
// valide (plus de recettes cassées par une apostrophe ou un guillemet).
// En cas d'échec passager, on réessaie une fois, puis avec le modèle de base.
async function askClaude(system, content, maxTokens, model, schema) {
  const models = [model || MODEL, model || MODEL];
  if (models[0] !== MODEL) models.push(MODEL);
  let lastErr;
  for (const m of models) {
    try {
      return await callClaude(system, content, maxTokens, m, schema);
    } catch (err) {
      lastErr = err;
      console.error("Tentative IA échouée (" + m + ") :", err.message);
    }
  }
  throw lastErr;
}

async function callClaude(system, content, maxTokens, model, schema) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      tools: [{ name: "repondre", description: "Renvoie la réponse structurée.", input_schema: schema }],
      tool_choice: { type: "tool", name: "repondre" },
      messages: [{ role: "user", content }],
    }),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Anthropic ${res.status}: ${txt.slice(0, 300)}`);
  }
  const data = await res.json();
  const block = (data.content || []).find((b) => b.type === "tool_use");
  if (block && block.input && typeof block.input === "object") return block.input;
  // Repli : JSON écrit en texte
  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Réponse IA sans JSON (stop: " + data.stop_reason + ")");
  return JSON.parse(text.slice(start, end + 1));
}

const SCHEMA_PHOTO = {
  type: "object",
  properties: { items: { type: "array", items: { type: "string" } } },
  required: ["items"],
};
const SCHEMA_RECETTE = {
  type: "object",
  properties: {
    name: { type: "string" },
    temps: { type: "string" },
    personnes: { type: "integer" },
    ingredients: {
      type: "array",
      items: {
        type: "object",
        properties: { n: { type: "string" }, q: { type: "string" }, manque: { type: "boolean" } },
        required: ["n", "q", "manque"],
      },
    },
    etapes: { type: "array", items: { type: "string" } },
  },
  required: ["name", "temps", "personnes", "ingredients", "etapes"],
};

async function analysePhoto(body) {
  const image = String(body.image || "");
  if (!image || image.length > MAX_IMAGE_BASE64) {
    const err = new Error("Image manquante ou trop lourde");
    err.status = 400;
    throw err;
  }
  const mediaType = ["image/jpeg", "image/png", "image/webp"].includes(body.media_type)
    ? body.media_type
    : "image/jpeg";
  const fr = body.lang !== "en";
  const system =
    "Tu identifies les aliments visibles sur une photo de réfrigérateur, de placard ou de courses. " +
    "Réponds UNIQUEMENT avec du JSON valide, sans texte autour, au format " +
    '{"items":["..."]}. ' +
    (fr ? "Noms en français, " : "Names in English, ") +
    "courts, sans marque ni quantité (ex : « œufs », « lait », « tomates », « riz », « jambon »), " +
    "mais PRÉCIS sur le type de produit quand on peut le savoir : pour les fromages donne la sorte (« fromage frais à tartiner » pour Kiri / Carré frais / St Môret / Philadelphia, « emmental râpé », « mozzarella », « comté », « camembert », « feta », « fromage blanc »…), " +
    "pareil pour les yaourts (« yaourt nature », « yaourt aux fruits », « crème dessert »), la viande (« blanc de poulet », « steak haché »), la charcuterie (« jambon blanc », « lardons », « saucisson »). " +
    "sans doublon, 40 éléments maximum. " +
    "Parcours TOUTE l'image méthodiquement, zone par zone : chaque étagère de haut en bas, les bacs à légumes, la porte du frigo, le fond et les coins, même les produits à moitié cachés ou un peu flous. " +
    "Lis les étiquettes des emballages (paquets, boîtes, bocaux, briques, pots, barquettes, bouteilles) pour savoir ce qu'ils contiennent. " +
    "Si tu reconnais le type de produit sans lire l'étiquette, donne un nom générique plutôt que de l'oublier : pot de yaourt → « yaourts », fromage emballé dont on ne voit pas la sorte → « fromage », barquette de charcuterie → « charcuterie », bouteille de sauce → « sauce ». " +
    "Compte aussi les boissons utiles en cuisine (lait, crème, jus), le beurre, les condiments (moutarde, ketchup, mayonnaise, cornichons), les œufs dans la porte. " +
    "Ignore tout ce qui ne se mange pas : médicaments, compléments, vaisselle, produits ménagers, cosmétiques. " +
    "Pour les plats tout prêts ou les sachets (nouilles instantanées, purée en flocons), donne le produit tel quel. N'invente pas d'aliment qui n'est pas sur la photo. " +
    'Si la photo ne montre aucun aliment, réponds {"items":[]}.';
  const out = await askClaude(
    system,
    [
      { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
      { type: "text", text: "Liste tous les aliments visibles sur cette photo, étagère par étagère, sans en oublier." },
    ],
    1200,
    PHOTO_MODEL,
    SCHEMA_PHOTO
  );
  // Filet de sécurité : on retire ce qui n'est clairement pas alimentaire,
  // même si l'IA l'a laissé passer.
  const NON_FOOD = /m[ée]dicament|comprim[ée]|g[ée]lule|pastille|alginate|parac[ée]tamol|ibuprof|doliprane|gaviscon|vitamine|compl[ée]ment|savon|lessive|vaisselle|[ée]ponge|shampo|dentifrice|cosm[ée]tique|cr[èe]me (solaire|hydratante)|\bpiles?\b|sac poubelle|essuie|papier toilette|nettoyant|javel|d[ée]tergent|insecticide/i;
  return { items: cleanList(out.items, 40, 50).filter((x) => !NON_FOOD.test(x)) };
}

async function inventerRecette(body) {
  const ingredients = cleanList(body.ingredients, 60, 60);
  if (!ingredients.length) {
    const err = new Error("Aucun ingrédient");
    err.status = 400;
    throw err;
  }
  const profil = body.profil || {};
  const exclusions = cleanList(profil.exclusions, 15, 60);
  const custom = cleanList(profil.custom, 20, 40);
  const personnes = Math.min(12, Math.max(1, Number(body.personnes) || 2));
  const eviter = cleanList(body.eviter, 10, 120);
  const fr = body.lang !== "en";

  const contraintes = [...exclusions, ...custom.map((c) => `ne contient pas : ${c}`)];
  const system =
    "Tu es le chef de l'application Menu du jour. Tu proposes UNE recette familiale, simple et anti-gaspi, " +
    "réalisable surtout avec les ingrédients que l'utilisateur a déjà. Tu peux supposer présents : sel, poivre, huile, eau. " +
    "Si un ingrédient indispensable manque, ajoute au plus 2 ingrédients à acheter et marque-les \"manque\": true. " +
    "Les contraintes alimentaires sont STRICTES (allergies possibles) : n'utilise jamais un ingrédient interdit, " +
    "même en petite quantité ou caché (sauces, bouillons, pâtes toutes prêtes). " +
    "Réponds UNIQUEMENT avec du JSON valide, sans texte autour, au format : " +
    '{"name":"...","temps":"25 min","personnes":2,"ingredients":[{"n":"...","q":"200 g","manque":false}],"etapes":["..."]}. ' +
    "Utilise chaque produit pour ce qu'il est : un fromage frais à tartiner (type Kiri) n'est ni de la feta, ni du fromage râpé, ni du fromage blanc ; ne remplace jamais un produit par un autre de la même famille. " +
    "N'utilise pas les produits trop vagues (« sauce », « restes de plat », « condiment ») sauf si la recette en a vraiment l'usage. Le champ q contient seulement la quantité (ex : « 100 g », « 2 »), le nom va dans n. " +
    "Tout ingrédient qui n'est pas dans la liste (hors sel, poivre, huile, eau) doit être marqué \"manque\": true. " +
    "5 à 8 étapes claires. " +
    (fr ? "Tout en français." : "Everything in English.");
  const text =
    `Ingrédients disponibles : ${ingredients.join(", ")}.\n` +
    `Nombre de personnes : ${personnes}.\n` +
    `Contraintes alimentaires : ${contraintes.length ? contraintes.join(" ; ") : "aucune"}.` +
    (eviter.length ? `\nPropose une recette différente de celles-ci : ${eviter.join(" ; ")}.` : "");
  const out = await askClaude(system, [{ type: "text", text }], 3000, MODEL, SCHEMA_RECETTE);

  const recipe = {
    name: String(out.name || "Recette").slice(0, 120),
    temps: String(out.temps || "").slice(0, 30),
    personnes: Number(out.personnes) || personnes,
    ingredients: (Array.isArray(out.ingredients) ? out.ingredients : []).slice(0, 25).map((i) => ({
      n: String((i && i.n) || "").slice(0, 80),
      q: String((i && i.q) || "").slice(0, 40),
      manque: !!(i && i.manque),
    })).filter((i) => i.n),
    etapes: cleanList(out.etapes, 12, 400),
  };
  if (!recipe.ingredients.length || !recipe.etapes.length) throw new Error("Recette incomplète");
  return { recipe };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Méthode non autorisée" });
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(503).json({ error: "IA pas encore activée" });
  }

  const body = req.body || {};
  if (!body.access_token) return res.status(401).json({ error: "Connexion requise" });

  const user = await getSupabaseUser(body.access_token);
  if (!user || !user.id) return res.status(401).json({ error: "Session invalide" });
  if (!(await hasAccess(user))) return res.status(402).json({ error: "Abonnement requis" });
  if (overLimit(user.id)) return res.status(429).json({ error: "Limite du jour atteinte" });

  try {
    if (body.action === "photo") return res.status(200).json(await analysePhoto(body));
    if (body.action === "recette") return res.status(200).json(await inventerRecette(body));
    return res.status(400).json({ error: "Action inconnue" });
  } catch (err) {
    console.error("Erreur IA :", err);
    return res.status(err.status || 500).json({ error: "Erreur IA" });
  }
}
