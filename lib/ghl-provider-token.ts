/**
 * Location-scoped OAuth token for the Preme sub-account, via the private
 * "Clover Riley" marketplace app (installed on Preme 2026-08-13).
 *
 * Why this exists: writing calls (with recordings) into native GHL conversation
 * threads requires a conversationProviderId, and provider messages reject the
 * location PIT ("You don't have access to the conversationProvider") AND the
 * agency Company-class token ("This authClass type is not allowed"). Only a
 * minted Location token works — same lesson as Clover's 07.FU build.
 *
 * Token store: the app's OAuth pair lives in CLOVER location custom values
 * (fu_oauth_access_token / fu_oauth_refresh_token / fu_oauth_expires_at),
 * shared with clover-ai-agency. We read it with a Clover full-scope PIT,
 * refresh when expired (writing the rotated pair back — GHL rotates refresh
 * tokens, every consumer must persist immediately), then mint a Preme Location
 * token and cache it under preme_oauth_loc_token / preme_oauth_loc_expires_at.
 */

const GHL = "https://services.leadconnectorhq.com"

const CLOVER_PIT = process.env.GHL_CLOVER_PIT || ""
const CLOVER_LOCATION = process.env.GHL_CLOVER_LOCATION_ID || "P9r0FgF8WFqeSpArVQDb"
const CLIENT_ID = process.env.GHL_APP_CLIENT_ID || ""
const CLIENT_SECRET = process.env.GHL_APP_CLIENT_SECRET || ""
const COMPANY_ID = process.env.GHL_COMPANY_ID || "9Edh3HXZvFOOxFGEOPeN"
const PREME_LOCATION = process.env.GHL_LOCATION_ID || "oJdpORlMqp7p4yuhYdNu"

const KEYS = {
  access: "fu_oauth_access_token",
  refresh: "fu_oauth_refresh_token",
  expires: "fu_oauth_expires_at",
  locAccess: "preme_oauth_loc_token",
  locExpires: "preme_oauth_loc_expires_at",
}

const pitHeaders = {
  Authorization: `Bearer ${CLOVER_PIT}`,
  Version: "2021-07-28",
  "Content-Type": "application/json",
}

type CV = { id: string; name: string; value: string }

async function allValues(): Promise<CV[]> {
  const r = await fetch(`${GHL}/locations/${CLOVER_LOCATION}/customValues`, {
    headers: pitHeaders,
    cache: "no-store",
  })
  if (!r.ok) return []
  return (await r.json())?.customValues ?? []
}

async function putValue(name: string, value: string) {
  const existing = (await allValues()).find((v) => v.name === name)
  const url = existing
    ? `${GHL}/locations/${CLOVER_LOCATION}/customValues/${existing.id}`
    : `${GHL}/locations/${CLOVER_LOCATION}/customValues`
  const res = await fetch(url, {
    method: existing ? "PUT" : "POST",
    headers: pitHeaders,
    body: JSON.stringify({ name, value }),
  })
  if (!res.ok) {
    throw new Error(`custom value ${name} write failed ${res.status}: ${(await res.text()).slice(0, 200)}`)
  }
}

async function tokenCall(params: Record<string, string>) {
  const res = await fetch(`${GHL}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      ...params,
    }),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`token ${res.status}: ${text.slice(0, 300)}`)
  return JSON.parse(text)
}

async function agencyAccessToken(): Promise<string> {
  const vs = await allValues()
  const get = (n: string) => vs.find((v) => v.name === n)?.value ?? ""
  const access = get(KEYS.access)
  const refresh = get(KEYS.refresh)
  const expiresAt = Number(get(KEYS.expires) || 0)
  if (access && Date.now() < expiresAt) return access
  if (!refresh) return ""
  try {
    const data = await tokenCall({
      grant_type: "refresh_token",
      refresh_token: refresh,
      user_type: "Location",
    })
    const tasks: Promise<void>[] = []
    if (data.access_token) tasks.push(putValue(KEYS.access, data.access_token))
    if (data.refresh_token) tasks.push(putValue(KEYS.refresh, data.refresh_token))
    if (data.expires_in)
      tasks.push(putValue(KEYS.expires, String(Date.now() + (data.expires_in - 300) * 1000)))
    await Promise.all(tasks)
    return data.access_token ?? ""
  } catch {
    return ""
  }
}

/** Location token for the Preme sub-account, cached in the shared store until expiry. */
export async function premeLocationToken(): Promise<string> {
  const vs = await allValues()
  const get = (n: string) => vs.find((v) => v.name === n)?.value ?? ""
  const cached = get(KEYS.locAccess)
  const cachedExp = Number(get(KEYS.locExpires) || 0)
  if (cached && Date.now() < cachedExp) return cached

  const agency = await agencyAccessToken()
  if (!agency) return ""

  const res = await fetch(`${GHL}/oauth/locationToken`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${agency}`,
      Version: "2021-07-28",
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({ companyId: COMPANY_ID, locationId: PREME_LOCATION }),
  })
  if (!res.ok) return ""
  const data = await res.json()
  const token = data.access_token ?? ""
  if (token) {
    await Promise.all([
      putValue(KEYS.locAccess, token),
      putValue(KEYS.locExpires, String(Date.now() + ((data.expires_in ?? 86400) - 300) * 1000)),
    ]).catch(() => null)
  }
  return token
}
