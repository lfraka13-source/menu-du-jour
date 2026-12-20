// api/create-checkout-session.js
// Reçoit le token de connexion de l'utilisateur (envoyé par le bouton
// "S'abonner" de l'app), vérifie son identité auprès de Supabase, puis crée
// une session de paiement Stripe et renvoie l'URL vers laquelle rediriger.
//
// Déploiement : place ce fichier dans /api à la racine de ton projet Vercel.
// Accessible ensuite à : https://tondomaine.fr/api/create-checkout-session

import Stripe from "stripe";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// Vérifie le token auprès de Supabase et renvoie l'utilisateur correspondant.
// On ne fait JAMAIS confiance à un identifiant envoyé tel quel par le
// navigateur : on redemande la vérité à Supabase avec le token fourni.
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

// Essai gratuit de 7 jours (carte bancaire demandée, rien n'est prélevé avant
// la fin de l'essai) : une seule fois par compte et par adresse mail.
// La règle "une fois par carte bancaire" est appliquée dans stripe-webhook.js.
async function trialAllowed(user) {
  try {
    const url =
      `${process.env.SUPABASE_URL}/rest/v1/abonnements` +
      `?select=stripe_subscription_id&user_id=eq.${encodeURIComponent(user.id)}&limit=1`;
    const r = await fetch(url, {
      headers: {
        apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      },
    });
    const rows = r.ok ? await r.json() : [];
    const subId = rows[0] && rows[0].stripe_subscription_id;
    // Seul un VRAI abonnement Stripe passé bloque l'essai (les anciennes
    // lignes de test sans abonnement Stripe réel sont ignorées).
    if (subId) {
      try {
        const prev = await stripe.subscriptions.retrieve(subId);
        if (!["incomplete", "incomplete_expired"].includes(prev.status)) return false; // déjà eu un abonnement / essai
      } catch (e) {
        // abonnement introuvable (ancien test) : on ignore
      }
    }
  } catch (e) {
    console.error("Vérification essai (Supabase) :", e);
  }
  if (user.email) {
    const customers = await stripe.customers.list({ email: user.email, limit: 5 });
    for (const c of customers.data) {
      const subs = await stripe.subscriptions.list({ customer: c.id, status: "all", limit: 10 });
      // Un paiement abandonné laisse un abonnement "incomplete" jamais payé :
      // il ne compte pas comme un essai déjà utilisé.
      const real = subs.data.filter((x) => !["incomplete", "incomplete_expired"].includes(x.status));
      if (real.length) return false; // cette adresse a déjà eu un abonnement / essai
    }
  }
  return true;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Méthode non autorisée" });
  }

  const { access_token } = req.body || {};
  if (!access_token) {
    return res.status(400).json({ error: "access_token manquant" });
  }

  const user = await getSupabaseUser(access_token);
  if (!user || !user.id) {
    return res.status(401).json({ error: "Session invalide, reconnecte-toi." });
  }

  try {
    const withTrial = await trialAllowed(user);
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      payment_method_collection: "always",
      subscription_data: withTrial
        ? {
            trial_period_days: 7,
            trial_settings: { end_behavior: { missing_payment_method: "cancel" } },
            metadata: { supabase_user_id: user.id },
          }
        : { metadata: { supabase_user_id: user.id } },
      payment_method_types: ["card"],
      line_items: [
        {
          price: process.env.STRIPE_PRICE_ID, // ID du prix récurrent créé dans Stripe
          quantity: 1,
        },
      ],
      // Relie ce paiement à l'utilisateur Supabase : c'est cette valeur que
      // le webhook (stripe-webhook.js) lit dans client_reference_id pour
      // savoir quel compte marquer comme "actif".
      client_reference_id: user.id,
      customer_email: user.email,
      success_url: `${process.env.APP_URL}?checkout=success`,
      cancel_url: `${process.env.APP_URL}?checkout=cancel`,
    });

    return res.status(200).json({ url: session.url });
  } catch (err) {
    console.error("Erreur création session Stripe :", err);
    return res.status(500).json({ error: "Erreur lors de la création du paiement" });
  }
}
