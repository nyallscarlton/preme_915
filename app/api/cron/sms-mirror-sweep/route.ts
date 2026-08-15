/**
 * SMS mirror sweep — keeps GHL threads in sync with Riley's Retell SMS chats.
 *
 * Why: Retell's inbound_sms_webhook_url fires only when a NEW chat starts, not
 * per message (found live 2026-08-15 — a long-running chat mirrored nothing
 * after its first turn). Chats also stay "ongoing" for days, so chat_ended
 * never fires either. This sweep lists recent chats and re-syncs each to GHL;
 * syncRetellChatToGhl dedupes by body, so running it repeatedly is safe.
 *
 * Auth: ?key=<PREME_CRON_KEY> or Vercel cron Authorization header.
 * Cadence: Vercel cron (daily, Hobby cap) + Mac LaunchAgent com.preme.smsmirror
 * every 5 min (same pattern as com.clover.lostsweep).
 */

import { NextRequest, NextResponse } from "next/server"
import { syncRetellChatToGhl } from "@/lib/ghl-client"

export const dynamic = "force-dynamic"
export const maxDuration = 60

const PREME_NUMBERS = new Set([
  "+14709425787", "+14707301614", "+14709342303",
  "+14704706861", "+14708024973", "+14709286438",
  "+14706196417", "+14708353966", "+14707405808",
])

const SWEEP_WINDOW_MS = 48 * 60 * 60 * 1000

type RetellMsg = { role: "agent" | "user"; content: string }

async function resolveGhlContactId(phone: string): Promise<string | null> {
  if (!phone) return null
  try {
    const digits = phone.replace(/\D/g, "")
    const res = await fetch(
      `https://services.leadconnectorhq.com/contacts/?locationId=${process.env.GHL_LOCATION_ID}&query=${encodeURIComponent(digits)}&limit=3`,
      { cache: "no-store", headers: { Authorization: `Bearer ${process.env.GHL_API_KEY}`, Version: "2021-07-28" } },
    )
    const data = await res.json() as { contacts?: Array<{ id: string; phone?: string }> }
    const match = (data.contacts || []).find(c =>
      (c.phone || "").replace(/\D/g, "").endsWith(digits.slice(-10))
    )
    return match?.id || null
  } catch { return null }
}

export async function GET(req: NextRequest) {
  const key = req.nextUrl.searchParams.get("key") || ""
  const auth = req.headers.get("authorization") || ""
  const cronKey = process.env.PREME_CRON_KEY || ""
  const vercelCron = process.env.CRON_SECRET ? auth === `Bearer ${process.env.CRON_SECRET}` : false
  if (!vercelCron && (!cronKey || key !== cronKey)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  }

  const listRes = await fetch("https://api.retellai.com/v3/list-chats", {
    method: "POST",
    cache: "no-store", headers: { Authorization: `Bearer ${process.env.RETELL_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ limit: 25, sort_order: "descending" }),
  })
  if (!listRes.ok) {
    return NextResponse.json({ error: `list-chats ${listRes.status}` }, { status: 502 })
  }
  const items = ((await listRes.json()) as { items?: Array<{
    chat_id: string; chat_status: string; start_timestamp?: number;
    to_number?: string; from_number?: string;
  }> }).items || []

  const cutoff = Date.now() - SWEEP_WINDOW_MS
  const results: Array<{ chat: string; lead: string; synced: boolean; reason?: string }> = []

  for (const c of items) {
    if ((c.start_timestamp || 0) < cutoff) continue
    const nums = [c.from_number || "", c.to_number || ""]
    if (!nums.some(n => PREME_NUMBERS.has(n))) continue
    const leadPhone = PREME_NUMBERS.has(c.from_number || "") ? (c.to_number || "") : (c.from_number || "")
    if (!leadPhone) continue

    try {
      const full = await fetch(`https://api.retellai.com/get-chat/${c.chat_id}`, {
        cache: "no-store", headers: { Authorization: `Bearer ${process.env.RETELL_API_KEY}` },
      })
      if (!full.ok) { results.push({ chat: c.chat_id, lead: leadPhone, synced: false, reason: `get-chat ${full.status}` }); continue }
      const msgs = (((await full.json()) as { message_with_tool_calls?: Array<{ role: string; content: string }> })
        .message_with_tool_calls || [])
        .filter(m => m.role === "agent" || m.role === "user") as RetellMsg[]
      if (msgs.length === 0) { results.push({ chat: c.chat_id, lead: leadPhone, synced: false, reason: "no msgs" }); continue }

      const contactId = await resolveGhlContactId(leadPhone)
      if (!contactId) { results.push({ chat: c.chat_id, lead: leadPhone, synced: false, reason: "no contact" }); continue }

      await syncRetellChatToGhl(contactId, msgs, leadPhone, c.chat_id)
      results.push({ chat: c.chat_id, lead: leadPhone, synced: true })
    } catch (err) {
      results.push({ chat: c.chat_id, lead: leadPhone, synced: false, reason: err instanceof Error ? err.message : "error" })
    }
  }

  return NextResponse.json({ swept: results.length, results })
}
