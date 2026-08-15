/**
 * Thin GHL v2 API client for the Preme sub-account.
 *
 * Centralizes the bearer-token + Version header dance and the contact PATCH
 * shape so callers don't repeat the boilerplate. Used by:
 *   - lib/preme-sms.ts (post-send state PATCHes)
 *   - app/api/preme/webhooks/* (pre-qual + 1003 lifecycle webhooks per Doc 02.14)
 *
 * Auth: GHL_API_KEY (Private Integration Token, "pit-…"). Reads at call time
 * (not module load) so test/dryRun paths don't blow up when env is absent.
 *
 * Failure policy: every helper returns { ok: boolean, error?: string }. Callers
 * decide whether to surface, retry, or swallow. Per Doc 02.14, post-send PATCH
 * failures must NOT block the SMS send (graceful degradation).
 */

const GHL_BASE = "https://services.leadconnectorhq.com"
const GHL_VERSION = "2021-07-28"

interface GhlResult<T = unknown> {
  ok: boolean
  status: number
  data?: T
  error?: string
}

function getCreds(): { apiKey: string; locationId: string } | { error: string } {
  const apiKey = process.env.GHL_API_KEY
  const locationId = process.env.GHL_LOCATION_ID
  if (!apiKey || !locationId) {
    return { error: "GHL_API_KEY or GHL_LOCATION_ID not configured" }
  }
  return { apiKey, locationId }
}

async function ghlFetch<T = unknown>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<GhlResult<T>> {
  const creds = getCreds()
  if ("error" in creds) return { ok: false, status: 0, error: creds.error }

  try {
    const res = await fetch(`${GHL_BASE}${path}`, {
      method,
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${creds.apiKey}`,
        Version: GHL_VERSION,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    let data: T | undefined
    try {
      data = text ? (JSON.parse(text) as T) : undefined
    } catch {
      // non-JSON response — leave data undefined
    }
    if (!res.ok) {
      return { ok: false, status: res.status, error: text || `HTTP ${res.status}`, data }
    }
    return { ok: true, status: res.status, data }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, status: 0, error: msg }
  }
}

export interface GhlContact {
  id: string
  tags?: string[]
  customFields?: Array<{ id?: string; key?: string; value?: string }>
  phone?: string
  email?: string
  firstName?: string
  lastName?: string
}

/** GET /contacts/{id} — returns the contact record. */
export async function getContact(contactId: string): Promise<GhlResult<{ contact: GhlContact }>> {
  return ghlFetch<{ contact: GhlContact }>("GET", `/contacts/${contactId}`)
}

/** Helper: does this contact carry the given tag? Returns ok:false if contact lookup fails. */
export async function contactHasTag(
  contactId: string,
  tag: string,
): Promise<GhlResult<{ has: boolean }>> {
  const r = await getContact(contactId)
  if (!r.ok || !r.data) return { ok: false, status: r.status, error: r.error || "no contact data" }
  const tags = r.data.contact?.tags || []
  return { ok: true, status: r.status, data: { has: tags.includes(tag) } }
}

/**
 * PUT /contacts/{id} — set one or more custom fields by key.
 * Idempotent: GHL accepts re-PATCHing the same value.
 */
export async function patchContactCustomFields(
  contactId: string,
  fields: Record<string, string | number | null>,
): Promise<GhlResult> {
  const customFields = Object.entries(fields).map(([key, value]) => ({
    key,
    field_value: value,
  }))
  return ghlFetch("PUT", `/contacts/${contactId}`, { customFields })
}

/** POST /contacts/{id}/tags — add tag(s). Idempotent. */
export async function addContactTags(
  contactId: string,
  tags: string[],
): Promise<GhlResult> {
  return ghlFetch("POST", `/contacts/${contactId}/tags`, { tags })
}

/** POST /contacts/{id}/notes — add a note visible in the contact activity feed. */
export async function addContactNote(
  contactId: string,
  body: string,
): Promise<GhlResult> {
  return ghlFetch("POST", `/contacts/${contactId}/notes`, { body })
}

/**
 * Look up a GHL contact by phone number.
 * Returns the first matching contact (id + firstName) or null if none found.
 */
export async function findContactByPhone(
  phone: string,
): Promise<{ id: string; firstName?: string } | null> {
  const creds = getCreds()
  if ("error" in creds) return null
  const digits = phone.replace(/\D/g, "").slice(-10)
  if (digits.length < 10) return null
  try {
    const res = await ghlFetch<{
      contacts?: Array<{ id: string; phone?: string; firstName?: string }>
    }>(
      "GET",
      `/contacts/?locationId=${creds.locationId}&query=${digits}&limit=3`,
    )
    if (!res.ok || !res.data?.contacts) return null
    return (
      res.data.contacts.find((c) =>
        (c.phone || "").replace(/\D/g, "").endsWith(digits),
      ) ?? null
    )
  } catch {
    return null
  }
}

/**
 * Find the first existing conversation for a contact, or create an SMS one.
 * Returns the conversationId.
 */
export async function findOrCreateConversation(
  contactId: string,
): Promise<GhlResult<{ conversationId: string }>> {
  const creds = getCreds()
  if ("error" in creds) return { ok: false, status: 0, error: creds.error }

  const searchRes = await ghlFetch<{ conversations?: Array<{ id: string }> }>(
    "GET",
    `/conversations/search?locationId=${creds.locationId}&contactId=${contactId}&limit=1`,
  )
  if (searchRes.ok && searchRes.data?.conversations?.length) {
    return { ok: true, status: 200, data: { conversationId: searchRes.data.conversations[0].id } }
  }

  const createRes = await ghlFetch<{ conversation?: { id: string } }>(
    "POST",
    "/conversations/",
    { locationId: creds.locationId, contactId },
  )
  if (!createRes.ok || !createRes.data?.conversation?.id) {
    return { ok: false, status: createRes.status, error: createRes.error || "failed to create conversation" }
  }
  return { ok: true, status: 201, data: { conversationId: createRes.data.conversation.id } }
}

/**
 * Sync a single SMS message into GHL's conversation thread.
 * Fire-and-forget safe — callers should never await this on the critical path.
 */
export async function syncSmsToGhl(
  contactId: string,
  direction: "inbound" | "outbound",
  body: string,
): Promise<GhlResult> {
  const convRes = await findOrCreateConversation(contactId)
  if (!convRes.ok || !convRes.data) return convRes
  const conversationId = convRes.data.conversationId

  if (direction === "inbound") {
    // /conversations/messages/inbound logs without sending and displays on the lead's side
    return ghlFetch("POST", "/conversations/messages/inbound", {
      type: "SMS",
      contactId,
      conversationId,
      message: body,
    })
  }

  return ghlFetch("POST", "/conversations/messages", {
    type: "SMS",
    contactId,
    conversationId,
    direction: "outbound",
    message: body,
  })
}

/**
 * Sync a full Retell SMS chat transcript into GHL, skipping messages already present.
 * Call this on every inbound webhook to keep GHL in sync with Riley's side of the conversation.
 *
 * Files through the marketplace-app provider (app location token +
 * conversationProviderId) so Riley's messages render as provider messages —
 * visually distinct from a human reply sent from the location's own number.
 * Same pattern as syncCallToGhl / HH's riley/sms route. Falls back to plain
 * PIT-authed posts if the app token is unavailable.
 */
export async function syncRetellChatToGhl(
  contactId: string,
  retellMessages: Array<{ role: "agent" | "user"; content: string }>,
  leadPhone?: string,
  chatId?: string,
): Promise<void> {
  const creds = getCreds()
  if ("error" in creds) return

  const convRes = await findOrCreateConversation(contactId)
  if (!convRes.ok || !convRes.data) return
  const conversationId = convRes.data.conversationId

  // High-water mark: with a chatId, preme.chat_mirror_state records how many
  // transcript messages are already mirrored — position is authoritative, so
  // repeated identical texts ("ok", "Test") can never be swallowed the way
  // body-matching dedup swallowed them (2026-08-15).
  let startIdx = 0
  let markState: ReturnType<typeof import("@supabase/supabase-js").createClient> | null = null
  if (chatId) {
    try {
      const { createClient } = await import("@supabase/supabase-js")
      const sb = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!,
        { db: { schema: "preme" } },
      )
      markState = sb as never
      const { data } = await sb.from("chat_mirror_state").select("mirrored_count").eq("chat_id", chatId).maybeSingle()
      startIdx = Math.min(data?.mirrored_count ?? 0, retellMessages.length)
    } catch { /* fall back to body dedup below */ chatId = undefined }
  }

  // Fetch existing GHL messages to deduplicate. Keyed by direction+body and
  // limited to the last 7 days — a bare-body key collided with months-old test
  // messages (a lead's "Test " reply was swallowed by a May message with the
  // same text, 2026-08-15).
  const existingRes = await ghlFetch<{ messages?: { messages?: Array<{ body?: string; direction?: string; dateAdded?: string }> } }>(
    "GET",
    `/conversations/${conversationId}/messages?limit=100`,
  )
  const dedupCutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
  const existingBodies = new Set(
    (existingRes.data?.messages?.messages || [])
      .filter((m) => {
        const t = m.dateAdded ? Date.parse(m.dateAdded) : NaN
        return isNaN(t) || t >= dedupCutoff
      })
      .map((m) => `${m.direction || ""}|${(m.body || "").trim()}`),
  )

  const smsProviderId = process.env.GHL_SMS_PROVIDER_ID || "6a7400d8048609cbe01fbad7"
  const premeLine = process.env.PREME_LINE_NUMBER || "+14709425787"
  let appToken: string | null = null
  try {
    const { premeLocationToken } = await import("./ghl-provider-token")
    appToken = await premeLocationToken()
  } catch { /* fall back to PIT path */ }

  for (const msg of retellMessages.slice(startIdx)) {
    const text = (msg.content || "").trim()
    const inbound = msg.role === "user"
    const key = `${inbound ? "inbound" : "outbound"}|${text}`
    // With a high-water mark the position already guarantees novelty; body
    // dedup only guards the no-chatId path.
    if (!text || (!chatId && existingBodies.has(key))) continue
    existingBodies.add(key) // prevent duplicates within this batch

    if (inbound && appToken) {
      // Provider path, inbound only: /messages/inbound accepts type "Custom" +
      // providerId and renders as a provider message. The outbound twin
      // (/messages/outbound) accepts type "Call" ONLY (07.TEL enum rule,
      // re-probed 2026-08-15: type SMS → 422), and the transmitting send path
      // (POST /conversations/messages + providerId) would re-send a text Retell
      // already delivered — so Riley's outbound mirror stays a plain SMS post.
      try {
        const res = await fetch(`${GHL_BASE}/conversations/messages/inbound`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${appToken}`,
            Version: "2021-04-15",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            type: "Custom",
            conversationId,
            conversationProviderId: smsProviderId,
            message: text,
            date: new Date().toISOString(),
            from: leadPhone || "",
            to: premeLine,
          }),
        })
        if (res.ok) continue
        console.error(`[ghl-client] provider inbound mirror failed ${res.status}: ${(await res.text()).slice(0, 200)}`)
      } catch { /* fall through to PIT path for this message */ }
    }

    if (inbound) {
      await ghlFetch("POST", "/conversations/messages/inbound", {
        type: "SMS",
        contactId,
        conversationId,
        message: text,
      }).catch(() => {})
    } else {
      // Provider-routed post: renders TYPE_CUSTOM_SMS and hands off to the
      // app's delivery URL, which is a NO-OP for the Preme location (Retell
      // already put this text on the wire). The previous plain post here made
      // GHL transmit a SECOND copy from the location's default number —
      // double-texting every lead (found live 2026-08-15).
      await ghlFetch("POST", "/conversations/messages", {
        type: "SMS",
        contactId,
        conversationId,
        message: text,
        conversationProviderId: smsProviderId,
      }).catch(() => {})
    }
  }

  if (chatId && markState) {
    try {
      await (markState as never as { from: (t: string) => { upsert: (v: unknown, o?: unknown) => PromiseLike<unknown> } })
        .from("chat_mirror_state")
        .upsert({ chat_id: chatId, mirrored_count: retellMessages.length, updated_at: new Date().toISOString() }, { onConflict: "chat_id" })
    } catch { /* next run re-derives from body dedup */ }
  }
}

/**
 * File a call (with playable recording) into the contact's native GHL
 * conversation thread as a TYPE_CUSTOM_CALL message.
 *
 * Needs the marketplace-app Location token + conversationProviderId — the
 * location PIT is rejected for provider messages (07.TEL hard-won rule).
 * GHL validates call.to against the CONTACT's phone regardless of real
 * direction, so legs are normalized (to = lead, from = Preme line); the
 * companion note keeps the true direction.
 */
export async function syncCallToGhl(
  contactId: string,
  leadPhone: string,
  args: { recordingUrl?: string; startTimestamp?: number },
): Promise<GhlResult> {
  const providerId = process.env.GHL_CALL_PROVIDER_ID || "6a6be8190b7cb1d15a91ccd7"
  const premeLine = process.env.PREME_LINE_NUMBER || "+14709425787"

  const convRes = await findOrCreateConversation(contactId)
  if (!convRes.ok || !convRes.data) return convRes

  const { premeLocationToken } = await import("./ghl-provider-token")
  const token = await premeLocationToken()
  if (!token) return { ok: false, status: 0, error: "no app location token" }

  try {
    const res = await fetch(`${GHL_BASE}/conversations/messages/outbound`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Version: "2021-04-15",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "Call",
        conversationId: convRes.data.conversationId,
        conversationProviderId: providerId,
        ...(args.recordingUrl ? { attachments: [args.recordingUrl] } : {}),
        date: new Date(args.startTimestamp ?? Date.now()).toISOString(),
        call: { to: leadPhone, from: premeLine, status: "completed" },
      }),
    })
    const text = await res.text()
    if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 300) }
    return { ok: true, status: res.status }
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * POST /contacts/upsert — find-or-create a contact by phone/email.
 * Returns the GHL contact id. Used by team sends so every Riley SMS
 * conversation has a contact + thread in GHL from message one.
 */
export async function upsertContact(args: {
  firstName?: string
  lastName?: string
  phone?: string
  email?: string
  tags?: string[]
}): Promise<GhlResult<{ contactId: string }>> {
  const creds = getCreds()
  if ("error" in creds) return { ok: false, error: creds.error }
  const res = await ghlFetch<{ contact?: { id?: string }; id?: string }>("POST", "/contacts/upsert", {
    locationId: creds.locationId,
    firstName: args.firstName,
    lastName: args.lastName,
    phone: args.phone,
    ...(args.email && !args.email.endsWith("@placeholder.preme") ? { email: args.email } : {}),
    ...(args.tags?.length ? { tags: args.tags } : {}),
  })
  if (!res.ok) return { ok: false, error: res.error }
  const contactId = (res.data as any)?.contact?.id || (res.data as any)?.id
  return contactId ? { ok: true, data: { contactId } } : { ok: false, error: "upsert returned no contact id" }
}

/** PUT /contacts/{id} — update the native email field on a GHL contact. */
export async function updateContactEmail(contactId: string, email: string): Promise<GhlResult> {
  return ghlFetch("PUT", `/contacts/${contactId}`, { email })
}

/** Convenience: state field + tag in one call. Sequenced — field PATCH first, then tag. */
export async function patchStateAndTag(
  contactId: string,
  fields: Record<string, string | number | null>,
  tags?: string[],
): Promise<GhlResult> {
  const fieldRes = await patchContactCustomFields(contactId, fields)
  if (!fieldRes.ok) return fieldRes
  if (tags && tags.length > 0) {
    return addContactTags(contactId, tags)
  }
  return fieldRes
}
