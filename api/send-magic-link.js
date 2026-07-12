// api/send-magic-link.js
// Reçoit l'email saisi par l'utilisateur, demande à Supabase de générer un
// lien de connexion magique, puis envoie cet email via Resend (le SMTP
// intégré de Supabase étant en panne).
//
// Variable d'environnement nécessaire en plus de celles déjà configurées :
// RESEND_API_KEY (Resend > API Keys > créer une clé)

async function generateSupabaseMagicLink(email, redirectTo) {
  const res = await fetch(`${process.env.SUPABASE_URL}/auth/v1/admin/generate_link`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify({
      type: "magiclink",
      email,
      options: { redirect_to: redirectTo },
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Supabase generate_link error: ${res.status} ${errText}`);
  }
  const data = await res.json();
  return data.action_link || (data.properties && data.properties.action_link);
}

async function sendEmailViaResend(email, link) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: "Menu du jour <no-reply@menu-du-jour.com>",
      to: [email],
      subject: "Ton lien de connexion — Menu du jour",
      html: `
        <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px;">
          <h2 style="margin-bottom:8px;">Menu du jour</h2>
          <p>Clique sur le bouton ci-dessous pour te connecter :</p>
          <p style="text-align:center;margin:28px 0;">
            <a href="${link}" style="background:#C1502E;color:#fff;padding:12px 24px;border-radius:24px;text-decoration:none;font-weight:600;display:inline-block;">
              Se connecter
            </a>
          </p>
          <p style="color:#888;font-size:13px;">Si tu n'as pas demandé ce lien, tu peux ignorer cet email.</p>
        </div>
      `,
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Resend error: ${res.status} ${errText}`);
  }
  return true;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Méthode non autorisée" });
  }

  const { email, redirect_to } = req.body || {};
  if (!email || typeof email !== "string" || !email.includes("@")) {
    return res.status(400).json({ error: "Email invalide" });
  }

  try {
    const link = await generateSupabaseMagicLink(email, redirect_to || process.env.APP_URL);
    if (!link) {
      throw new Error("Aucun lien renvoyé par Supabase");
    }
    await sendEmailViaResend(email, link);
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("Erreur envoi magic link :", err);
    return res.status(500).json({ error: "Erreur lors de l'envoi de l'email" });
  }
}
