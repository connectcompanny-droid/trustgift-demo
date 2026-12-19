import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Payment proof reminders: in-app notification (created in the database) + e-mail (sent here).
//
// Two callers:
//   * Administrator (Admin panel): Authorization: Bearer <admin user JWT>, body { "user_id": "<uuid>" } for
//     one member or {} for every eligible member. The admin RPC creates the notifications and logs.
//   * Scheduler (pg_cron + pg_net): header x-cron-secret = CRON_SECRET, body { "mode": "auto" }. Only runs
//     when payment_reminder_settings.auto_enabled is true and honours the delay / interval / maximum.
//
// Secrets (supabase secrets set ...): CRON_SECRET, RESEND_API_KEY, REMINDER_FROM_EMAIL (e.g.
// "TrustGift <no-reply@your-domain>"), SITE_URL (default https://trustgift.shop). SUPABASE_URL,
// SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase. Without RESEND_API_KEY the
// in-app notification is still created and the log gets email_status = "email_provider_not_configured".
// Needs migration 20261216070000 (email_error, email_sent_at columns on payment_reminder_logs).

const allowedOrigins = [
  "https://trustgift.shop",
  "https://www.trustgift.shop",
  "https://connectcompanny-droid.github.io"
];
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Recipient = {
  user_id: string;
  username: string;
  email: string;
  language: string;
  notification_id: string;
  log_id: string;
};

// Extra origins (comma separated) can be added with: supabase secrets set EXTRA_ALLOWED_ORIGINS=https://a.com,https://b.com
const extraOrigins = (Deno.env.get("EXTRA_ALLOWED_ORIGINS") ?? "").split(",").map(item => item.trim()).filter(Boolean);
// Local development origins are refused in production unless explicitly enabled:
//   supabase secrets set ALLOW_LOCALHOST_ORIGIN=true
const allowLocalhost = Deno.env.get("ALLOW_LOCALHOST_ORIGIN") === "true";
const isLocalOrigin = (origin: string) => allowLocalhost && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

// Constant-time comparison of two secrets (hashes first so the lengths always match).
async function safeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b))
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

// E-mail spam guards (per member and per administrator), measured on payment_reminder_logs.
const MEMBER_COOLDOWN_MINUTES = 10;
const ADMIN_WINDOW_MINUTES = 10;
const ADMIN_MAX_PER_WINDOW = 200;

function originAllowed(origin: string | null) {
  return origin !== null && (allowedOrigins.includes(origin) || extraOrigins.includes(origin) || isLocalOrigin(origin));
}

function corsHeaders(origin: string | null, requestedHeaders: string | null = null) {
  return {
    ...(originAllowed(origin) ? { "Access-Control-Allow-Origin": origin as string } : {}),
    // Echo what the browser asks for, so newer supabase-js headers never break the preflight.
    "Access-Control-Allow-Headers": requestedHeaders || "authorization, apikey, x-client-info, content-type, x-cron-secret",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin, Access-Control-Request-Headers"
  };
}

function json(body: Record<string, unknown>, status: number, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" }
  });
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));

const copy: Record<string, { subject: string; greeting: string; body: string; button: string; footer: string }> = {
  EN: {
    subject: "Your TrustGift payment proof is still missing",
    greeting: "Hello {name},",
    body: "Your account is ready, but we have not received your payment proof yet. Upload it from your dashboard to join a board.",
    button: "Upload my payment proof",
    footer: "If you already sent it, please ignore this message."
  },
  FR: {
    subject: "Votre preuve de paiement TrustGift est toujours attendue",
    greeting: "Bonjour {name},",
    body: "Votre compte est prêt, mais nous n'avons pas encore reçu votre preuve de paiement. Envoyez-la depuis votre tableau de bord pour rejoindre un tableau.",
    button: "Envoyer ma preuve de paiement",
    footer: "Si vous l'avez déjà envoyée, ignorez ce message."
  },
  ES: {
    subject: "Aún falta tu comprobante de pago de TrustGift",
    greeting: "Hola {name},",
    body: "Tu cuenta está lista, pero aún no hemos recibido tu comprobante de pago. Envíalo desde tu panel para unirte a un plan.",
    button: "Enviar mi comprobante de pago",
    footer: "Si ya lo enviaste, ignora este mensaje."
  },
  PT: {
    subject: "Seu comprovante de pagamento TrustGift ainda não chegou",
    greeting: "Olá {name},",
    body: "Sua conta está pronta, mas ainda não recebemos seu comprovante de pagamento. Envie-o pelo seu painel para entrar em um quadro.",
    button: "Enviar meu comprovante de pagamento",
    footer: "Se você já enviou, ignore esta mensagem."
  }
};

function renderEmail(recipient: Recipient, siteUrl: string) {
  const text = copy[recipient.language] ?? copy.EN;
  const name = escapeHtml(recipient.username);
  const link = `${siteUrl}/#dashboard`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#111">
  <p>${text.greeting.replace("{name}", name)}</p>
  <p>${text.body}</p>
  <p><a href="${link}" style="display:inline-block;padding:12px 18px;background:#a9df00;color:#111;text-decoration:none;border-radius:8px;font-weight:700">${text.button}</a></p>
  <p style="color:#666;font-size:12px">${text.footer}</p>
</div>`;
  const plain = `${text.greeting.replace("{name}", recipient.username)}\n\n${text.body}\n\n${text.button}: ${link}\n\n${text.footer}`;
  return { subject: text.subject, html, plain };
}

type EmailResult = { status: "sent" | "failed" | "email_provider_not_configured"; detail: string | null };

// The detail is a short provider status/message. It never contains the API key.
async function sendEmail(recipient: Recipient, siteUrl: string): Promise<EmailResult> {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("REMINDER_FROM_EMAIL");
  if (!apiKey || !from) {
    return { status: "email_provider_not_configured", detail: "RESEND_API_KEY or REMINDER_FROM_EMAIL is not set" };
  }
  const message = renderEmail(recipient, siteUrl);
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [recipient.email], subject: message.subject, html: message.html, text: message.plain })
    });
    if (!response.ok) {
      let providerMessage = "";
      try {
        const body = await response.json();
        providerMessage = String(body?.message ?? body?.name ?? "").slice(0, 160);
      } catch { /* body was not JSON */ }
      console.error("E-mail provider rejected a reminder.", response.status, providerMessage);
      return { status: "failed", detail: `HTTP ${response.status}${providerMessage ? `: ${providerMessage}` : ""}` };
    }
    return { status: "sent", detail: null };
  } catch (error) {
    console.error("E-mail provider could not be reached.", error instanceof Error ? error.message : error);
    return { status: "failed", detail: "Provider unreachable" };
  }
}

Deno.serve(async request => {
  const origin = request.headers.get("Origin");
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin, request.headers.get("Access-Control-Request-Headers")) });
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);
  // Browsers always send Origin; a disallowed one is refused outright (server-to-server calls have none).
  if (origin !== null && !originAllowed(origin)) return json({ error: "Origin not allowed" }, 403, origin);

  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anonKey || !serviceKey) return json({ error: "Function is not configured" }, 500, origin);
  const service = createClient(url, serviceKey, { auth: { persistSession: false } });
  const siteUrl = (Deno.env.get("SITE_URL") ?? "https://trustgift.shop").replace(/\/$/, "");

  let payload: { user_id?: unknown; mode?: unknown } = {};
  try {
    payload = await request.json();
  } catch {
    payload = {};
  }

  let recipients: Recipient[] = [];
  let mode: "auto" | "manual";

  const cronSecret = Deno.env.get("CRON_SECRET");
  const presentedSecret = request.headers.get("x-cron-secret");
  if (presentedSecret !== null) {
    // Scheduler.
    if (!cronSecret || !(await safeEqual(presentedSecret, cronSecret))) return json({ error: "Forbidden" }, 403, origin);
    mode = "auto";
    const { data, error } = await service.rpc("queue_payment_proof_reminders", {
      p_user_id: null, p_trigger_mode: "auto", p_triggered_by: null
    });
    if (error) {
      console.error("Could not queue the automatic reminders.", error.message);
      return json({ error: "Could not queue reminders" }, 500, origin);
    }
    recipients = (data ?? []) as Recipient[];
  } else {
    // Administrator: the admin RPC itself checks the admin claim of the caller's JWT.
    mode = "manual";
    const authorization = request.headers.get("Authorization");
    if (!authorization) return json({ error: "Sign in as an administrator" }, 401, origin);
    const userClient = createClient(url, anonKey, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false }
    });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData.user) return json({ error: "Invalid session" }, 401, origin);
    if (userData.user.app_metadata?.trustgift_admin !== true) return json({ error: "Administrators only" }, 403, origin);

    let targetUser: string | null = null;
    if (payload.user_id !== undefined && payload.user_id !== null) {
      if (typeof payload.user_id !== "string" || !UUID_REGEX.test(payload.user_id)) {
        return json({ error: "Invalid user" }, 400, origin);
      }
      targetUser = payload.user_id;
    }
    // Rate limiting against e-mail spam.
    const since = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const { count: adminRecent } = await service
      .from("payment_reminder_logs")
      .select("id", { count: "exact", head: true })
      .eq("triggered_by", userData.user.id)
      .gte("created_at", since(ADMIN_WINDOW_MINUTES));
    if ((adminRecent ?? 0) >= ADMIN_MAX_PER_WINDOW) {
      return json({ error: "Too many reminders were sent recently. Try again in a few minutes." }, 429, origin);
    }
    if (targetUser) {
      const { count: memberRecent } = await service
        .from("payment_reminder_logs")
        .select("id", { count: "exact", head: true })
        .eq("user_id", targetUser)
        .gte("created_at", since(MEMBER_COOLDOWN_MINUTES));
      if ((memberRecent ?? 0) > 0) {
        return json({ error: `This member was reminded less than ${MEMBER_COOLDOWN_MINUTES} minutes ago.` }, 429, origin);
      }
    }
    const { data, error } = await userClient.rpc("admin_queue_payment_proof_reminders", {
      p_user_id: targetUser, p_trigger_mode: "manual"
    });
    if (error) return json({ error: error.message }, 400, origin);
    recipients = (data ?? []) as Recipient[];
  }

  const summary = { sent: 0, failed: 0, email_provider_not_configured: 0, in_app: recipients.length };
  let firstError: string | null = null;
  for (const recipient of recipients) {
    const result = await sendEmail(recipient, siteUrl);
    if (result.status === "sent") summary.sent += 1;
    else if (result.status === "failed") summary.failed += 1;
    else summary.email_provider_not_configured += 1;
    if (result.detail && !firstError) firstError = result.detail;
    const { error } = await service
      .from("payment_reminder_logs")
      .update({
        channel_email: result.status === "sent",
        email_status: result.status,
        email_error: result.detail,
        email_sent_at: result.status === "sent" ? new Date().toISOString() : null
      })
      .eq("id", recipient.log_id);
    if (error) console.error("Could not record the e-mail status.", error.message);
  }

  return json({ ok: true, mode, ...summary, first_error: firstError }, 200, origin);
});
