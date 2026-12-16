import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const allowedOrigins = [
  "https://trustgift.shop",
  "https://www.trustgift.shop",
  "https://connectcompanny-droid.github.io"
];

type InvitationPayload = {
  action?: unknown;
  email?: unknown;
  token?: unknown;
  invitationId?: unknown;
  userId?: unknown;
  role?: unknown;
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_REGEX = /^[A-Za-z0-9_-]{43}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isAllowedOrigin(origin: string | null): origin is string {
  return origin !== null && allowedOrigins.includes(origin);
}

function corsHeaders(origin: string | null) {
  return {
    ...(isAllowedOrigin(origin) ? { "Access-Control-Allow-Origin": origin } : {}),
    "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin"
  };
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  origin: string | null
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(origin),
      "Content-Type": "application/json"
    }
  });
}

async function hashToken(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

function createToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function isAdmin(user: { app_metadata?: Record<string, unknown> }): boolean {
  return user.app_metadata?.trustgift_admin === true;
}

// Only the owner account may invite or remove administrators. Override with:
//   supabase secrets set OWNER_ADMIN_EMAIL=owner@example.com
const OWNER_EMAIL = (Deno.env.get("OWNER_ADMIN_EMAIL") ?? "trustgifts00@gmail.com").trim().toLowerCase();

function isOwner(user: { email?: string; email_confirmed_at?: string | null; app_metadata?: Record<string, unknown> }): boolean {
  return isAdmin(user)
    && Boolean(user.email_confirmed_at)
    && (user.email ?? "").trim().toLowerCase() === OWNER_EMAIL;
}

const OWNER_ONLY_MESSAGE = "Only the TrustGift owner account can invite or remove administrators.";

async function writeAudit(
  client: ReturnType<typeof createClient>,
  entry: { adminId: string; action: string; targetUserId?: string | null; targetUsername?: string | null; details?: Record<string, unknown> }
) {
  const { error } = await client.from("admin_audit_log").insert({
    admin_id: entry.adminId,
    action: entry.action,
    target_user_id: entry.targetUserId ?? null,
    target_username: entry.targetUsername ?? null,
    details: entry.details ?? {}
  });
  if (error) console.error("Could not write the admin audit log.", error.message);
}

Deno.serve(async request => {
  const origin = request.headers.get("origin");

  if (request.method === "OPTIONS") {
    if (origin && !isAllowedOrigin(origin)) return new Response(null, { status: 403 });
    return new Response("ok", { headers: corsHeaders(origin) });
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Use POST for this endpoint." }, 405, origin);
  }
  if (origin && !isAllowedOrigin(origin)) {
    return jsonResponse({ error: "This site is not allowed to use this endpoint." }, 403, origin);
  }

  let payload: InvitationPayload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "The request body must be valid JSON." }, 400, origin);
  }

  const authorization = request.headers.get("authorization");
  const tokenMatch = authorization?.match(/^Bearer\s+(.+)$/i);
  if (!tokenMatch) {
    return jsonResponse({ error: "Sign in before using support invitations." }, 401, origin);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    console.error("Support invitation function is missing Supabase server credentials.");
    return jsonResponse({ error: "The support invitation service is not configured." }, 500, origin);
  }

  const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
  const { data: userData, error: userError } = await serviceClient.auth.getUser(tokenMatch[1]);
  if (userError || !userData.user) {
    return jsonResponse({ error: "Your session is invalid or expired. Sign in again." }, 401, origin);
  }

  if (payload.action === "create") {
    if (!isAdmin(userData.user)) {
      return jsonResponse({ error: "Only a TrustGift administrator can create staff invitations." }, 403, origin);
    }
    const role = payload.role === "admin" ? "admin" : "support";
    if (role === "admin" && !isOwner(userData.user)) {
      return jsonResponse({ error: OWNER_ONLY_MESSAGE }, 403, origin);
    }

    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    if (!email || email.length > 254 || !EMAIL_REGEX.test(email)) {
      return jsonResponse({ error: "Enter a valid e-mail address." }, 400, origin);
    }

    const { error: revokeError } = await serviceClient
      .from("support_agent_invitations")
      .update({ status: "revoked" })
      .eq("email", email)
      .eq("status", "pending");
    if (revokeError) {
      console.error("Could not replace the previous support invitation.", revokeError.message);
      return jsonResponse({ error: "Could not create the support invitation. Check the invitation migration." }, 500, origin);
    }

    const rawToken = createToken();
    const tokenHash = await hashToken(rawToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const { error: insertError } = await serviceClient
      .from("support_agent_invitations")
      .insert({
        email,
        token_hash: tokenHash,
        invited_by: userData.user.id,
        expires_at: expiresAt,
        role
      });
    if (insertError) {
      console.error("Could not store a support invitation.", insertError.message);
      return jsonResponse({ error: "Could not create the support invitation. Check the invitation migration." }, 500, origin);
    }

    if (role === "admin") {
      await writeAudit(serviceClient, {
        adminId: userData.user.id, action: "invite_admin", details: { email }
      });
    }
    return jsonResponse({ token: rawToken, expiresAt, role }, 201, origin);
  }

  if (payload.action === "list") {
    if (!isAdmin(userData.user)) {
      return jsonResponse({ error: "Only a TrustGift administrator can manage support access." }, 403, origin);
    }

    const { data: invitations, error: invitationsError } = await serviceClient
      .from("support_agent_invitations")
      .select("id, email, status, role, expires_at, created_at")
      .order("created_at", { ascending: false })
      .limit(100);
    if (invitationsError) {
      console.error("Could not list support invitations.", invitationsError.message);
      return jsonResponse({ error: "Could not load support invitations." }, 500, origin);
    }

    const { data: agents, error: agentsError } = await serviceClient
      .from("support_agents")
      .select("user_id, created_at")
      .order("created_at", { ascending: false });
    if (agentsError) {
      console.error("Could not list support agents.", agentsError.message);
      return jsonResponse({ error: "Could not load support agents. Apply the access-management migration." }, 500, origin);
    }

    const emailsById = new Map<string, string>();
    const adminAccounts: { userId: string; email: string }[] = [];
    for (let page = 1; ; page += 1) {
      const { data: users, error: usersError } = await serviceClient.auth.admin.listUsers({
        page,
        perPage: 1000
      });
      if (usersError) {
        console.error("Could not load support agent accounts.", usersError.message);
        return jsonResponse({ error: "Could not load support agent accounts." }, 500, origin);
      }
      users.users.forEach(agentUser => {
        emailsById.set(agentUser.id, agentUser.email ?? "");
        if (isAdmin(agentUser)) adminAccounts.push({ userId: agentUser.id, email: agentUser.email ?? "" });
      });
      if (users.users.length < 1000) break;
    }

    return jsonResponse({
      invitations: invitations ?? [],
      canManageAdmins: isOwner(userData.user),
      ownerEmail: OWNER_EMAIL,
      admins: adminAccounts,
      agents: (agents ?? []).map(agent => ({
        userId: agent.user_id,
        email: emailsById.get(agent.user_id) ?? ""
      }))
    }, 200, origin);
  }

  if (payload.action === "revoke") {
    if (!isAdmin(userData.user)) {
      return jsonResponse({ error: "Only a TrustGift administrator can manage support access." }, 403, origin);
    }
    const invitationId = typeof payload.invitationId === "string" ? payload.invitationId.trim() : "";
    if (!UUID_REGEX.test(invitationId)) {
      return jsonResponse({ error: "Choose a valid pending invitation." }, 400, origin);
    }
    if (!isOwner(userData.user)) {
      const { data: target } = await serviceClient
        .from("support_agent_invitations").select("role").eq("id", invitationId).maybeSingle();
      if (target?.role === "admin") return jsonResponse({ error: OWNER_ONLY_MESSAGE }, 403, origin);
    }
    const { data: revoked, error: revokeError } = await serviceClient
      .from("support_agent_invitations")
      .update({ status: "revoked" })
      .eq("id", invitationId)
      .eq("status", "pending")
      .select("id")
      .maybeSingle();
    if (revokeError) {
      console.error("Could not revoke a support invitation.", revokeError.message);
      return jsonResponse({ error: "Could not revoke the support invitation." }, 500, origin);
    }
    if (!revoked) {
      return jsonResponse({ error: "This invitation is no longer pending." }, 409, origin);
    }
    return jsonResponse({ ok: true }, 200, origin);
  }

  if (payload.action === "remove_agent") {
    if (!isAdmin(userData.user)) {
      return jsonResponse({ error: "Only a TrustGift administrator can manage support access." }, 403, origin);
    }
    const userId = typeof payload.userId === "string" ? payload.userId.trim() : "";
    if (!UUID_REGEX.test(userId)) {
      return jsonResponse({ error: "Choose a valid support agent." }, 400, origin);
    }
    if (userId === userData.user.id) {
      return jsonResponse({ error: "You cannot remove your own support access from this panel." }, 400, origin);
    }
    const { data: targetData, error: targetError } = await serviceClient.auth.admin.getUserById(userId);
    if (targetError || !targetData.user) {
      console.error("Could not find the support agent account.", targetError?.message);
      return jsonResponse({ error: "Could not find that support agent." }, 404, origin);
    }
    if (isAdmin(targetData.user)) {
      return jsonResponse({ error: "Administrator access cannot be changed from this panel." }, 403, origin);
    }

    const { error: accessError } = await serviceClient
      .from("support_agents")
      .delete()
      .eq("user_id", userId);
    if (accessError) {
      console.error("Could not remove support access.", accessError.message);
      return jsonResponse({ error: "Could not remove support access. Apply the access-management migration." }, 500, origin);
    }
    const appMetadata = { ...targetData.user.app_metadata };
    delete appMetadata.support_agent;
    const { error: metadataError } = await serviceClient.auth.admin.updateUserById(userId, {
      app_metadata: appMetadata
    });
    if (metadataError) {
      console.error("Could not update support agent metadata.", metadataError.message);
      return jsonResponse({ error: "Support access was removed, but the account metadata could not be updated." }, 500, origin);
    }
    return jsonResponse({ ok: true }, 200, origin);
  }

  if (payload.action === "remove_admin") {
    if (!isOwner(userData.user)) {
      return jsonResponse({ error: OWNER_ONLY_MESSAGE }, 403, origin);
    }
    const userId = typeof payload.userId === "string" ? payload.userId.trim() : "";
    if (!UUID_REGEX.test(userId)) {
      return jsonResponse({ error: "Choose a valid administrator." }, 400, origin);
    }
    if (userId === userData.user.id) {
      return jsonResponse({ error: "You cannot remove your own administrator access." }, 400, origin);
    }
    const { data: targetData, error: targetError } = await serviceClient.auth.admin.getUserById(userId);
    if (targetError || !targetData.user || !isAdmin(targetData.user)) {
      return jsonResponse({ error: "Could not find that administrator." }, 404, origin);
    }
    if ((targetData.user.email ?? "").trim().toLowerCase() === OWNER_EMAIL) {
      return jsonResponse({ error: "The owner account cannot be removed." }, 403, origin);
    }
    const appMetadata = { ...targetData.user.app_metadata };
    delete appMetadata.trustgift_admin;
    const { error: metadataError } = await serviceClient.auth.admin.updateUserById(userId, {
      app_metadata: appMetadata
    });
    if (metadataError) {
      console.error("Could not remove administrator access.", metadataError.message);
      return jsonResponse({ error: "Could not remove administrator access." }, 500, origin);
    }
    await writeAudit(serviceClient, {
      adminId: userData.user.id, action: "remove_admin", targetUserId: userId,
      details: { email: targetData.user.email ?? null }
    });
    return jsonResponse({ ok: true }, 200, origin);
  }

  if (payload.action === "redeem") {
    const rawToken = typeof payload.token === "string" ? payload.token.trim() : "";
    if (!TOKEN_REGEX.test(rawToken)) {
      return jsonResponse({ error: "This support invitation is invalid." }, 400, origin);
    }

    const user = userData.user;
    if (!user.email || !user.email_confirmed_at) {
      return jsonResponse({ error: "Confirm your e-mail address before accepting this invitation." }, 403, origin);
    }

    const tokenHash = await hashToken(rawToken);
    const { data: invitation, error: invitationError } = await serviceClient
      .from("support_agent_invitations")
      .select("id, email, status, role, expires_at, accepted_by")
      .eq("token_hash", tokenHash)
      .maybeSingle();
    if (invitationError) {
      console.error("Could not look up a support invitation.", invitationError.message);
      return jsonResponse({ error: "Could not verify the support invitation." }, 500, origin);
    }
    if (!invitation || invitation.email !== user.email.trim().toLowerCase()) {
      return jsonResponse({ error: "This invitation does not match your signed-in e-mail address." }, 403, origin);
    }

    if (invitation.status !== "pending") {
      return jsonResponse({ error: "This support invitation has already been used or revoked." }, 410, origin);
    }

    const nowIso = new Date().toISOString();
    if (new Date(invitation.expires_at).getTime() <= Date.now()) {
      const { error: revokeError } = await serviceClient
        .from("support_agent_invitations")
        .update({ status: "revoked" })
        .eq("id", invitation.id)
        .eq("status", "pending");
      if (revokeError) {
        console.error("Could not revoke an expired support invitation.", revokeError.message);
        return jsonResponse({ error: "Could not update the expired support invitation. Try again." }, 500, origin);
      }
      return jsonResponse({ error: "This support invitation has expired. Ask an administrator for a new link." }, 410, origin);
    }

    const { data: claimedInvitation, error: claimError } = await serviceClient
      .from("support_agent_invitations")
      .update({
        status: "accepted",
        accepted_by: user.id,
        accepted_at: nowIso
      })
      .eq("id", invitation.id)
      .eq("status", "pending")
      .gt("expires_at", nowIso)
      .select("id")
      .maybeSingle();
    if (claimError) {
      console.error("Could not redeem the support invitation.", claimError.message);
      return jsonResponse({ error: "Could not redeem the support invitation. Try again." }, 500, origin);
    }
    if (!claimedInvitation) {
      return jsonResponse({ error: "This support invitation has already been used, revoked, or expired." }, 410, origin);
    }

    const { data: latestUserData, error: latestUserError } =
      await serviceClient.auth.admin.getUserById(user.id);
    if (latestUserError || !latestUserData.user) {
      console.error("Could not reload the invited account before granting access.", latestUserError?.message);
      return jsonResponse({ error: "Could not activate Support access. Ask an administrator to create a new invitation." }, 500, origin);
    }

    const grantsAdmin = invitation.role === "admin";
    const appMetadata = grantsAdmin
      ? { ...latestUserData.user.app_metadata, trustgift_admin: true }
      : { ...latestUserData.user.app_metadata, support_agent: true };
    const { error: roleError } = await serviceClient.auth.admin.updateUserById(user.id, {
      app_metadata: appMetadata
    });
    if (roleError) {
      console.error("Could not grant the support-agent role.", roleError.message);
      return jsonResponse({ error: "The invitation was accepted, but Support access could not be activated. Ask an administrator to create a new invitation." }, 500, origin);
    }

    if (grantsAdmin) {
      await writeAudit(serviceClient, {
        adminId: user.id, action: "grant_admin", targetUserId: user.id,
        details: { email: user.email ?? null, invitation_id: invitation.id }
      });
      return jsonResponse({ ok: true, role: "admin", administrator: true }, 200, origin);
    }

    const { error: accessError } = await serviceClient
      .from("support_agents")
      .upsert({ user_id: user.id }, { onConflict: "user_id" });
    if (accessError) {
      console.error("Could not add the support-agent access record.", accessError.message);
      return jsonResponse({ error: "The invitation was accepted, but Support access could not be activated. Ask an administrator to create a new invitation." }, 500, origin);
    }

    return jsonResponse({ ok: true, role: "support", supportAgent: true }, 200, origin);
  }

  return jsonResponse({ error: "Choose a valid support invitation action." }, 400, origin);
});