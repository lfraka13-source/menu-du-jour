// api/create-portal-session.js
// Bouton "Gérer mon abonnement" : vérifie l'identité de l'utilisateur auprès
// de Supabase, retrouve son identifiant client Stripe, puis ouvre le portail
// client Stripe (changer de carte, voir ses factures, résilier).
//
// Accessible à : https://menu-du-jour.com/api/create-portal-session

import Stripe from "stripe";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// Vérifie le token auprès de Supabase et renvoie l'utilisateur correspondant.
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

// Lit l'identifiant client Stripe enregistré par le webhook dans la table
// "abonnements" (clé service_role : côté serveur uniquement).
async function getStripeCustomerId(userId) {
  const url =
    `${process.env.SUPABASE_URL}/rest/v1/abonnements` +
    `?select=stripe_customer_id&user_id=eq.${encodeURIComponent(userId)}&limit=1`;
  const res = await fetch(url, {
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
  });
  if (!res.ok) return null;
  const rows = await res.json();
  return rows && rows[0] ? rows[0].stripe_customer_id : null;
}

// Si la ligne Supabase n'a pas l'identifiant client, on le cherche dans
// Stripe à partir de l'adresse mail du compte.
async function findCustomerByEmail(email) {
  if (!email) return null;
  const list = await stripe.customers.list({ email, limit: 1 });
  return list.data[0] ? list.data[0].id : null;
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
    const customerId =
      (await getStripeCustomerId(user.id)) || (await findCustomerByEmail(user.email));

    if (!customerId) {
      return res.status(404).json({ error: "Aucun abonnement trouvé pour ce compte." });
    }

    const portal = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: process.env.APP_URL || "https://menu-du-jour.com",
    });

    return res.status(200).json({ url: portal.url });
  } catch (err) {
    console.error("Erreur portail Stripe :", err);
    return res.status(500).json({ error: "Erreur lors de l'ouverture du portail" });
  }
}
