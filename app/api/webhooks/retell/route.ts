export const dynamic = "force-dynamic"
/**
 * Preme Home Loans — Retell Webhook Handler
 *
 * Receives call events from Retell AI voice agent:
 * - call_started: Log call initiation
 * - call_ended: Store transcript & recording
 * - call_analyzed: Extract qualification data, create lead, notify LO
 */

import { NextRequest, NextResponse } from "next/server"
import { createAdminClient, createZentrxClient } from "@/lib/supabase/admin"
import { triggerEmailOnlyFollowUp, triggerLeadFollowUp, type LeadForFollowUp } from "@/lib/lead-followup"
// New 13-step Preme cadence — auto-cancel hook
import { cancelRemainingCadence } from "@/lib/preme-cadence"
import {
  upsertCreditRange, upsertPropertyType, upsertLoanPurpose,
  upsertLoanType, upsertPropertyAddress, upsertLoanAmount,
  upsertTimeline, upsertName, upsertEmail,
} from "@/lib/contact-state"

// Allow up to 120s — recording downloads from Retell can be slow
export const maxDuration = 120

const MC_URL = process.env.MC_WEBHOOK_URL || "http://localhost:3000"
const MC_AUTH = "Basic YWRtaW46Mll1bmdueWFsbHMh"

// Internal team numbers used for role-play training — skip lead creation & alerts
const TRAINING_PHONES = new Set([
  "+14706225965",
  "+19453088322",
])

const NO_ANSWER_REASONS = [
  "dial_busy",
  "dial_failed",
  "dial_no_answer",
  "invalid_destination",
  "voicemail_reached",
]

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const { event, call } = body

    const leadId = call?.metadata?.lead_id || null
    const callerPhone = call?.from_number || call?.to_number || ""

    switch (event) {
      case "call_started": {
        logToMC("call_started", {
          call_id: call.call_id,
          lead_id: leadId,
          phone: callerPhone,
          direction: call.direction || "outbound",
          timestamp: new Date().toISOString(),
        })
        break
      }

      case "call_ended": {
        const transcript = call.transcript || null
        const recordingUrl = call.recording_url || null
        const callSummary = call.call_analysis?.call_summary || null
        const noAnswer = NO_ANSWER_REASONS.includes(call.disconnection_reason)

        logToMC("call_ended", {
          call_id: call.call_id,
          lead_id: leadId,
          duration_ms: call.duration_ms,
          disconnection_reason: call.disconnection_reason,
          no_answer: noAnswer,
          has_transcript: !!transcript,
          has_recording: !!recordingUrl,
        })

        // Persist recording to Supabase Storage (fire-and-forget)
        if (recordingUrl) {
          persistRecording(call.call_id, recordingUrl).catch((err) =>
            console.error("[retell-preme] Recording persistence failed (call_ended):", err)
          )
        }

        // ── Classify call outcome ──
        const callAnalysis = call.call_analysis || {}
        const inVoicemail = callAnalysis.in_voicemail === true || call.disconnection_reason === "voicemail_reached"
        const callSuccessful = callAnalysis.call_successful === true
        const durationSec = call.duration_ms ? Math.round(call.duration_ms / 1000) : 0
        const userSentiment = callAnalysis.user_sentiment || ""
        const customData = callAnalysis.custom_analysis_data || {}
        const leadTemp = customData.lead_temperature || ""

        let callOutcome: string
        if (call.disconnection_reason === "invalid_destination" || call.disconnection_reason === "unallocated_number") {
          callOutcome = "bad_number"
        } else if (noAnswer || durationSec < 10) {
          callOutcome = "no_answer"
        } else if (inVoicemail) {
          callOutcome = "voicemail"
        } else if (callSuccessful && !inVoicemail) {
          callOutcome = "connected_qualified"
        } else if (!inVoicemail && durationSec > 15 && (userSentiment === "Negative" || leadTemp === "Cold" || customData.caller_intent?.toLowerCase()?.includes("not interested"))) {
          callOutcome = "connected_not_interested"
        } else if (!inVoicemail && durationSec > 15) {
          callOutcome = "connected_not_ready"
        } else {
          callOutcome = "no_answer"
        }

        // Update or insert the call entry in lead_messages.
        // Cadence-initiated calls don't pre-create a row, so UPDATE alone misses them
        // — without this row, the safety net never sees call_outcome and cadence keeps firing.
        try {
          const adminSb = createAdminClient()
          const durationStr = durationSec > 0 ? `${Math.floor(durationSec / 60)}m ${durationSec % 60}s` : "0s"

          const messageBody = `📞 Call ${noAnswer ? "— No answer" : `— ${durationStr}`}${callSummary ? `\n\n${callSummary}` : ""}`
          const messageMetadata = {
            call_id: call.call_id,
            status: noAnswer ? "no_answer" : "completed",
            duration_ms: call.duration_ms,
            duration_str: durationStr,
            recording_url: recordingUrl,
            transcript: transcript,
            disconnection_reason: call.disconnection_reason,
            call_outcome: callOutcome,
          }

          // Try to update an existing row first
          const { data: updated } = await adminSb
            .from("lead_messages")
            .update({
              body: messageBody,
              call_outcome: callOutcome,
              metadata: messageMetadata,
            })
            .eq("type", "call")
            .filter("metadata->>call_id", "eq", call.call_id)
            .select("id")

          // If no existing row was found, insert a new one (cadence-initiated call)
          if (!updated || updated.length === 0) {
            if (leadId) {
              await adminSb.from("lead_messages").insert({
                lead_id: leadId,
                direction: "outbound",
                type: "call",
                body: messageBody,
                from_number: call.from_number || "+14709425787",
                to_number: call.to_number || "+10000000000",
                call_outcome: callOutcome,
                status: noAnswer ? "no_answer" : "completed",
                metadata: messageMetadata,
              })
            }
          }
        } catch (err) {
          console.error("[retell-preme] Failed to upsert call message entry:", err)
        }

        // ── Outcome-based cadence management ──
        // CONNECTED_QUALIFIED or CONNECTED_NOT_INTERESTED or BAD_NUMBER → cancel all cadence
        // VOICEMAIL or NO_ANSWER or CONNECTED_NOT_READY → leave cadence running
        const shouldCancelCadence = ["connected_qualified", "connected_not_interested", "bad_number"].includes(callOutcome)

        if (leadId && shouldCancelCadence) {
          // 1. New Preme cadence cancel
          try {
            const result = await cancelRemainingCadence(leadId, "connected")
            console.log(`[retell-preme] Auto-cancel (preme.lead_cadence_queue): cancelled ${result.cancelled} pending steps for lead ${leadId}`)
          } catch (err) {
            console.error("[retell-preme] preme cadence cancel failed:", err)
          }

          // 2. Legacy zentryx queue cancel (best-effort — may have nothing for new leads)
          try {
            const adminSb = createAdminClient()
            await adminSb
              .from("lead_followup_queue")
              .update({
                status: "cancelled",
                result: { reason: "call_answered", call_id: call.call_id, duration_ms: call.duration_ms },
                completed_at: new Date().toISOString(),
              })
              .eq("lead_id", leadId)
              .eq("status", "pending")
          } catch (err) {
            console.error("[retell-preme] legacy queue cancel failed:", err)
          }

          // 3. Cancel sequence_enrollments + update lead status based on outcome
          try {
            const zxSb = createZentrxClient()
            await zxSb
              .from("sequence_enrollments")
              .update({ status: "completed", completed_at: new Date().toISOString(), pause_reason: `call_${callOutcome}` })
              .eq("lead_id", leadId)
              .eq("status", "active")

            const leadStatus = callOutcome === "connected_qualified" ? "qualified"
              : callOutcome === "connected_not_interested" ? "not_interested"
              : callOutcome === "bad_number" ? "bad_number"
              : "contacted"

            await zxSb
              .from("leads")
              .update({ status: leadStatus, updated_at: new Date().toISOString() })
              .eq("id", leadId)
              .in("status", ["new", "calling", "contacting", "contacted"])
            console.log(`[retell-preme] Cancelled cadence, set lead ${leadId} to ${leadStatus} (outcome: ${callOutcome})`)
          } catch (err) {
            console.error("[retell-preme] sequence/status update failed:", err)
          }

          // Send final "no problem" SMS for not-interested leads
          if (callOutcome === "connected_not_interested") {
            try {
              const Retell = (await import("retell-sdk")).default
              const retellClient = new Retell({ apiKey: process.env.RETELL_API_KEY! })
              const phone = callerPhone.replace(/\D/g, "")
              const e164 = phone.startsWith("1") ? `+${phone}` : `+1${phone}`
              await retellClient.chat.createSMSChat({
                from_number: process.env.RETELL_PHONE_NUMBER || "+14709425787",
                to_number: e164,
                retell_llm_dynamic_variables: {
                  initial_message: "No problem at all. If your situation changes, reply to this and I'll be here.",
                },
                metadata: { source: "not_interested_final_sms" },
              })
            } catch (err) {
              console.error("[retell-preme] Not-interested final SMS failed:", err)
            }
          }
        }

        // Auto-capture: create a lead record for real (non-training) inbound calls
        // lasting 30+ seconds where no lead record exists yet.
        const CONNECTED_OUTCOMES = ["connected_qualified", "connected_not_interested", "connected_not_ready"]
        if (!leadId && CONNECTED_OUTCOMES.includes(callOutcome) && !TRAINING_PHONES.has(callerPhone) && !TRAINING_PHONES.has(call.from_number || "")) {
          try {
            const adminSb = createAdminClient()
            const digits = callerPhone.replace(/\D/g, "").slice(-10)
            if (digits.length >= 10) {
              const { data: existingLead } = await adminSb
                .from("leads")
                .select("id")
                .or(`phone.ilike.%${digits}%`)
                .maybeSingle()

              if (!existingLead) {
                const e164 = `+1${digits}`
                // Extract name from transcript if available
                let firstName = "Inbound"
                let lastName = "Caller"
                if (callSummary) {
                  // Try to pull a name from the call summary
                  const nameMatch = callSummary.match(/(?:caller|customer|borrower|investor|client)(?:\s+(?:is|named|called))?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i)
                  if (nameMatch) {
                    const parts = nameMatch[1].trim().split(/\s+/)
                    firstName = parts[0] || "Inbound"
                    lastName = parts.slice(1).join(" ") || "Caller"
                  }
                }

                const PREME_VERTICAL_ID = "6508f228-d3f5-4846-a936-363e4109fd6a"
                const { data: newLead, error: leadErr } = await adminSb
                  .from("leads")
                  .insert({
                    vertical_id: PREME_VERTICAL_ID,
                    first_name: firstName,
                    last_name: lastName,
                    phone: e164,
                    email: null,
                    source: "inbound_call",
                    status: "new",
                    retell_call_id: call.call_id,
                    retell_summary: call.call_analysis?.call_summary || null,
                    retell_recording_url: call.recording_url || null,
                  })
                  .select("id")
                  .single()

                if (!leadErr && newLead) {
                  console.log(`[retell-preme] Auto-captured lead ${newLead.id} from inbound call ${call.call_id} (${Math.round(call.duration_ms / 1000)}s)`)

                  // Enroll inbound caller into follow-up cadence ONLY if Riley sent
                  // the application during the call. These are quality leads who asked
                  // for the app — they need nurture to complete it.
                  // If Riley did NOT send the app, this is not a quality inbound lead
                  // and does not get automatic follow-up.
                  const appSentDuringCall = (call.tool_calls || []).some(
                    (tc: { name?: string }) => tc.name === "send_application" || tc.name === "create_lead_and_text"
                  ) || call.call_analysis?.custom_analysis_data?.application_sent === true
                    || call.call_analysis?.custom_analysis_data?.application_sent === "true"

                  if (appSentDuringCall) {
                    try {
                      const { enqueueCadenceFromStep } = await import("@/lib/preme-cadence")
                      await enqueueCadenceFromStep({
                        id: newLead.id,
                        first_name: firstName,
                        last_name: lastName,
                        phone: e164,
                        email: undefined,
                      }, 4) // Start from step 4 (T+7min follow-up SMS) — skip initial calls since they already talked to Riley
                      console.log(`[retell-preme] Inbound lead ${newLead.id} asked for app — enrolled in follow-up cadence from step 4`)
                    } catch (err) {
                      console.error("[retell-preme] Cadence enrollment for inbound lead failed:", err)
                    }
                  } else {
                    console.log(`[retell-preme] Inbound lead ${newLead.id} — no app sent, skipping cadence (not quality)`)
                  }
                }
              }
            }
          } catch (err) {
            console.error("[retell-preme] Auto-capture lead failed (non-fatal):", err)
          }
        }

        // Queue follow-ups for no-answer / voicemail outbound calls
        // These leads didn't get reached — they need SMS + callback attempts
        if (leadId && noAnswer && call.direction === "outbound" && !TRAINING_PHONES.has(callerPhone)) {
          try {
            const adminSb = createAdminClient()
            // Check if there are already pending follow-ups for this lead
            const { data: existing } = await adminSb
              .from("lead_followup_queue")
              .select("id")
              .eq("lead_id", leadId)
              .eq("status", "pending")
              .limit(1)

            if (!existing || existing.length === 0) {
              // Get lead info for follow-up
              const { data: lead } = await adminSb
                .from("leads")
                .select("id, first_name, last_name, phone, email, loan_type, source, status")
                .eq("id", leadId)
                .single()

              if (lead && lead.status !== "converted" && lead.status !== "dead") {
                await triggerLeadFollowUp({
                  id: lead.id,
                  first_name: lead.first_name,
                  last_name: lead.last_name,
                  phone: lead.phone,
                  email: lead.email,
                  loan_type: lead.loan_type,
                  source: lead.source,
                  status: lead.status,
                })
                console.log(`[retell-preme] Queued no-answer follow-ups for lead ${leadId}`)
              }
            }
          } catch (err) {
            console.error("[retell-preme] Failed to queue no-answer follow-ups:", err)
          }
        }
        break
      }

      case "call_analyzed": {
        const analysis = call.call_analysis?.custom_analysis_data || {}

        // Extract mortgage-specific post-call analysis fields
        const leadTemperature: string | null = analysis.lead_temperature || null
        const creditScoreRange: string | null = analysis.credit_score_range || null
        const propertyType: string | null = analysis.property_type || null
        const propertyAddress: string | null = analysis.property_address || null
        const loanType: string | null = analysis.loan_type_confirmed || null
        const loanPurpose: string | null = analysis.loan_purpose || null
        const loanAmount: string | null = analysis.estimated_loan_amount || null
        const propertyValue: string | null = analysis.estimated_value || null
        const timeline: string | null = analysis.timeline || null
        const hasEntity: boolean = analysis.has_entity === true || analysis.has_entity === "true"
        const experienceLevel: string | null = analysis.experience_level || null
        const wantsCallback = analysis.wants_callback === true || analysis.wants_callback === "true"
        const objections: string | null = analysis.objections || null
        const score: number | null = analysis.score ? parseInt(analysis.score) : null
        const isPreApproved = analysis.is_pre_approved === true
        const existingApplication = analysis.existing_application || null
        const callerIntent: string | null = analysis.caller_intent || null

        const isTraining = TRAINING_PHONES.has(callerPhone) || TRAINING_PHONES.has(call.from_number || "")

        const isQualified =
          !isTraining && (leadTemperature === "Hot" || (leadTemperature === "Warm" && wantsCallback))

        // Caller name
        const callerName = [
          call.metadata?.first_name || analysis.first_name || "",
          call.metadata?.last_name || analysis.last_name || "",
        ].filter(Boolean).join(" ") || "Unknown Caller"

        // --- Create/update lead in Preme DB ---
        if (isQualified) {
          try {
            const { createClient } = await import("@supabase/supabase-js")
            const url = process.env.NEXT_PUBLIC_SUPABASE_URL
            const key = process.env.SUPABASE_SERVICE_ROLE_KEY
            if (url && key) {
              const supabase = createClient(url, key)

              // Check if we already have an application from this phone
              const digits = callerPhone.replace(/\D/g, "").slice(-10)
              const { data: existingApp } = await supabase
                .from("loan_applications")
                .select("id, status, application_number")
                .or(`applicant_phone.ilike.%${digits}%`)
                .order("created_at", { ascending: false })
                .limit(1)
                .maybeSingle()

              if (!existingApp) {
                // Create a new draft application from call data
                const nameParts = callerName.split(" ")
                const appNumber = `PREME-CALL-${Date.now().toString(36).toUpperCase()}`

                await supabase.from("loan_applications").insert({
                  applicant_name: callerName,
                  applicant_phone: callerPhone,
                  applicant_email: analysis.email || `${callerPhone.replace(/\D/g, "").slice(-10)}@placeholder.preme`,
                  application_number: appNumber,
                  status: "submitted",
                  loan_type: loanType || null,
                  loan_purpose: loanPurpose || null,
                  property_type: propertyType || null,
                  loan_amount: loanAmount ? parseFloat(loanAmount.replace(/[^0-9.]/g, "")) : null,
                  property_address: propertyAddress || null,
                  property_value: propertyValue ? parseFloat(propertyValue.replace(/[^0-9.]/g, "")) : null,
                  credit_score_range: creditScoreRange || null,
                  submitted_at: new Date().toISOString(),
                })
              }
            }
          } catch (err) {
            console.error("[retell-preme] DB error (non-fatal):", err)
          }

          // Create a lead record and queue email follow-ups for qualified voice leads
          try {
            const adminSb = createAdminClient()
            const callerEmail = analysis.email || null
            const nameParts = callerName.split(" ")
            const firstName = nameParts[0] || "there"
            const lastName = nameParts.slice(1).join(" ") || ""

            // Check if a lead already exists for this phone
            const digits = callerPhone.replace(/\D/g, "").slice(-10)
            const { data: existingLead } = await adminSb
              .from("leads")
              .select("id")
              .or(`phone.ilike.%${digits}%`)
              .maybeSingle()

            if (!existingLead) {
              const e164 = digits.length === 10 ? `+1${digits}` : `+${digits}`
              const { data: newLead, error: leadErr } = await adminSb
                .from("leads")
                .insert({
                  first_name: firstName,
                  last_name: lastName,
                  phone: e164,
                  email: callerEmail || `${digits}@placeholder.preme`,
                  loan_type: loanType || null,
                  source: "retell_voice",
                  status: "qualified",
                })
                .select("id")
                .single()

              if (!leadErr && newLead && callerEmail) {
                // Queue email follow-ups for the new voice lead
                triggerEmailOnlyFollowUp({
                  id: newLead.id,
                  first_name: firstName,
                  last_name: lastName,
                  phone: e164,
                  email: callerEmail,
                  loan_type: loanType || null,
                  source: "retell_voice",
                  status: "qualified",
                }).catch((err) =>
                  console.error("[retell-preme] Email follow-up trigger failed:", err)
                )
                console.log(`[retell-preme] Created lead ${newLead.id} with email follow-ups for ${callerEmail}`)
              }
            } else if (callerEmail) {
              // Lead exists — check if they already have pending follow-ups
              const { data: pendingActions } = await adminSb
                .from("lead_followup_queue")
                .select("id")
                .eq("lead_id", existingLead.id)
                .eq("status", "pending")
                .limit(1)

              if (!pendingActions || pendingActions.length === 0) {
                // No pending follow-ups — queue email nurture
                triggerEmailOnlyFollowUp({
                  id: existingLead.id,
                  first_name: firstName,
                  last_name: lastName,
                  phone: callerPhone,
                  email: callerEmail,
                  loan_type: loanType || null,
                  source: "retell_voice",
                  status: "qualified",
                }).catch((err) =>
                  console.error("[retell-preme] Email follow-up trigger failed:", err)
                )
              }
            }
          } catch (err) {
            console.error("[retell-preme] Lead creation for voice lead failed (non-fatal):", err)
          }
        }

        // --- Cancel follow-up cadence for qualified leads ---
        // Critical: call_analyzed fires AFTER call_ended. call_ended often lacks
        // call_analysis data, so outcome gets mis-classified. This block catches
        // that by cancelling cadence when we KNOW the lead qualified.
        if (isQualified && leadId) {
          try {
            const adminSb = createAdminClient()
            await adminSb
              .from("lead_followup_queue")
              .update({
                status: "cancelled",
                result: { reason: "lead_qualified", temperature: leadTemperature },
                completed_at: new Date().toISOString(),
              })
              .eq("lead_id", leadId)
              .eq("status", "pending")

            // Cancel new Preme cadence queue (prevents double-calls after qualification)
            try {
              const result = await cancelRemainingCadence(leadId, "qualified_on_call_analyzed")
              console.log(`[retell-preme] call_analyzed: cancelled ${result.cancelled} cadence steps for qualified lead ${leadId}`)
            } catch (err) {
              console.error("[retell-preme] call_analyzed cadence cancel failed:", err)
            }

            // Update lead status to qualified
            await adminSb
              .from("leads")
              .update({ status: "qualified" })
              .eq("id", leadId)
          } catch (err) {
            console.error("[retell-preme] Failed to cancel follow-ups on qualification:", err)
          }
        }

        // --- Correct call_outcome on lead_messages if call_ended mis-classified ---
        if (leadId) {
          try {
            const adminSb = createAdminClient()
            const correctOutcome = isQualified ? "connected_qualified"
              : (leadTemperature === "Cold" || callerIntent?.toLowerCase()?.includes("not interested")) ? "connected_not_interested"
              : "connected_not_ready"

            await adminSb
              .from("lead_messages")
              .update({ call_outcome: correctOutcome })
              .eq("lead_id", leadId)
              .eq("type", "call")
              .filter("metadata->>call_id", "eq", call.call_id)
          } catch (err) {
            console.error("[retell-preme] call_analyzed outcome correction failed:", err)
          }
        }

        // --- MC Pipeline sync ---
        if (isQualified) {
          logToMC("lead_qualified", {
            name: callerName,
            phone: callerPhone,
            property_address: propertyAddress || "",
            loan_type: loanType || "",
            source: "retell_voice",
            status: "warm",
            entity: "preme",
          })
        }

        // --- contact_state: write qualifying facts (M1-M4 gateways) ---
        {
          const leadPhone = call.direction === "outbound"
            ? (call.to_number || callerPhone)
            : (call.from_number || callerPhone)
          if (leadPhone && !isTraining) {
            const digits = leadPhone.replace(/\D/g, "")
            const e164 = digits.startsWith("1") ? `+${digits}` : `+1${digits}`
            if (creditScoreRange) upsertCreditRange(e164, creditScoreRange, "voice").catch(() => {})
            if (propertyType) upsertPropertyType(e164, propertyType, "voice").catch(() => {})
            if (loanPurpose) upsertLoanPurpose(e164, loanPurpose, "voice").catch(() => {})
            if (loanType) upsertLoanType(e164, loanType, "voice").catch(() => {})
            if (propertyAddress) upsertPropertyAddress(e164, propertyAddress, "voice").catch(() => {})
            if (loanAmount) { const amt = parseFloat(loanAmount.replace(/[^0-9.]/g, "")); if (!isNaN(amt)) upsertLoanAmount(e164, amt, "voice").catch(() => {}) }
            if (timeline) upsertTimeline(e164, timeline, "voice").catch(() => {})
            const firstName = analysis.first_name || callerName.split(" ")[0] || ""
            const lastName = analysis.last_name || callerName.split(" ").slice(1).join(" ") || ""
            if (firstName || lastName) upsertName(e164, firstName, lastName, "voice").catch(() => {})
            if (analysis.email && !String(analysis.email).includes("@placeholder.preme")) {
              upsertEmail(e164, String(analysis.email), "voice").catch(() => {})
            }
          }
        }

        // --- Memory system: store interaction ---
        // Phone key: for outbound calls FROM Preme, the lead is to_number; for inbound, the lead is from_number.
        // Preme schema is used — createClient defaults to public which has no contact_interactions table.
        try {
          const leadPhone = call.direction === "outbound"
            ? (call.to_number || callerPhone)
            : (call.from_number || callerPhone)
          if (leadPhone && !TRAINING_PHONES.has(leadPhone)) {
            const { createClient } = await import("@supabase/supabase-js")
            const url = process.env.NEXT_PUBLIC_SUPABASE_URL
            const key = process.env.SUPABASE_SERVICE_ROLE_KEY
            if (url && key) {
              const supabase = createClient(url, key, { db: { schema: "preme" } })
              await supabase.from("contact_interactions").insert({
                phone: leadPhone,
                channel: "voice",
                direction: call.direction || "inbound",
                content: call.transcript?.slice(0, 2000) || null,
                summary: call.call_analysis?.call_summary?.slice(0, 500) || null,
                metadata: {
                  call_id: call.call_id,
                  duration_ms: call.duration_ms,
                  temperature: leadTemperature?.toLowerCase(),
                  score,
                  loan_type: loanType,
                  is_training: isTraining,
                },
              })
            }
          }

          {
            // --- GHL sync: every Preme call (in + out) must show on the GHL
            // contact too, not just the portal thread. Fire-safe; upserts the
            // contact so organic portal leads (no GHL record yet) get one.
            // Runs for TRAINING numbers too (2026-08-15, Nyalls's test calls
            // were invisible in GHL) — the thread is the monitoring window;
            // lead creation, memory writes, and alerts stay suppressed above.
            if (leadPhone) {
              try {
                const { findContactByPhone, upsertContact, addContactNote, syncCallToGhl } = await import("@/lib/ghl-client")
                let ghlContactId: string | null = null
                const found = await findContactByPhone(leadPhone)
                if (found) {
                  ghlContactId = found.id
                } else {
                  const nameParts = (callerName || "").split(" ")
                  const created = await upsertContact({
                    phone: leadPhone,
                    firstName: nameParts[0] || "Unknown",
                    lastName: nameParts.slice(1).join(" ") || "Caller",
                    tags: ["preme_portal_call"],
                  })
                  if (created.ok && created.data) ghlContactId = created.data.contactId
                }
                if (ghlContactId) {
                  const dir = call.direction === "outbound" ? "Outbound" : "Inbound"
                  const durS = Math.round((call.duration_ms || 0) / 1000)
                  const note =
                    `📞 ${dir} call (${durS}s) — Riley/Preme line\n` +
                    `Summary: ${call.call_analysis?.call_summary || "(no summary)"}\n` +
                    (call.recording_url ? `Recording: ${call.recording_url}\n` : "") +
                    `Call ID: ${call.call_id}`
                  await addContactNote(ghlContactId, note)
                  // File the call into the native conversation thread with the
                  // playable recording (TYPE_CUSTOM_CALL via the marketplace app).
                  const filed = await syncCallToGhl(ghlContactId, leadPhone, {
                    recordingUrl: call.recording_url,
                    startTimestamp: call.start_timestamp,
                  })
                  if (!filed.ok) {
                    console.error("[retell-preme] GHL thread call filing failed:", filed.status, filed.error)
                  }
                }
              } catch (err) {
                console.error("[retell-preme] GHL call sync failed:", err)
              }
            }
          }
        } catch {
          // Non-fatal
        }

        // Log to MC
        logToMC("call_analyzed", {
          call_id: call.call_id,
          lead_id: leadId,
          caller_name: callerName,
          temperature: leadTemperature,
          score,
          qualified: isQualified,
          loan_type: loanType,
          property_address: propertyAddress,
          caller_intent: callerIntent,
          is_training: isTraining,
        })

        // Persist recording to Supabase Storage (fire-and-forget)
        if (call.recording_url) {
          persistRecording(call.call_id, call.recording_url).catch((err) =>
            console.error("[retell-preme] Recording persistence failed (call_analyzed):", err)
          )
        }

        // --- Auto Sales Coach: review every call ---
        await triggerCallReview({
          callId: call.call_id,
          agentId: call.agent_id || "",
          direction: call.direction || "inbound",
          callerPhone,
          callerName,
          durationSeconds: call.duration_ms ? Math.round(call.duration_ms / 1000) : 0,
          recordingUrl: call.recording_url || null,
          transcript: call.transcript || "",
          disconnectReason: call.disconnection_reason || "",
          leadTemperature,
          leadScore: score,
          loanType,
          callerIntent,
          callSummary: call.call_analysis?.call_summary || null,
          callAt: new Date().toISOString(),
          analysis: { ...analysis, is_training: isTraining },
        })

        break
      }

      // ── SMS conversations ────────────────────────────────────────────
      // Riley's voice and text agents share one LLM, but only voice was ever
      // written back here — so she remembered every call and forgot every text.
      // Proven live 2026-08-01: mid-call she said "I don't have visibility into
      // the text thread." This closes that half of the loop.
      case "chat_ended":
      case "chat_analyzed": {
        const chat = body.chat ?? {}
        const chatId: string = chat.chat_id || ""
        // Whichever party isn't us is the contact.
        const OURS = new Set(["+14709425787", "+14709167713"])
        const phone: string =
          [chat.to_number, chat.from_number].find((n: string) => n && !OURS.has(n)) || ""
        const transcript: string = chat.transcript || ""
        if (!chatId || !phone || !transcript.trim()) break

        try {
          const adminSb = createAdminClient()
          const summary = chat.chat_analysis?.chat_summary || ""
          const metadata = {
            chat_id: chatId,
            channel: "sms",
            transcript,
            summary,
            sentiment: chat.chat_analysis?.user_sentiment,
            successful: chat.chat_analysis?.chat_successful,
          }
          // Idempotent: chat_ended and chat_analyzed both fire for one thread.
          const { data: existing } = await adminSb
            .from("lead_messages")
            .select("id")
            .eq("type", "sms")
            .filter("metadata->>chat_id", "eq", chatId)

          const leadId =
            chat.metadata?.lead_id ||
            (
              await adminSb.from("leads").select("id").eq("phone", phone).limit(1).maybeSingle()
            ).data?.id ||
            null

          const messageBody = `💬 SMS conversation${summary ? `\n\n${summary}` : ""}\n\n${transcript}`
          if (existing && existing.length > 0) {
            await adminSb
              .from("lead_messages")
              .update({ body: messageBody, metadata })
              .eq("id", existing[0].id)
          } else if (leadId) {
            await adminSb.from("lead_messages").insert({
              lead_id: leadId,
              direction: "outbound",
              type: "sms",
              body: messageBody,
              from_number: chat.from_number || "+14709425787",
              to_number: chat.to_number || phone,
              status: "completed",
              metadata,
            })
          }

          // Same structured-memory extractors the voice path uses, tagged as the
          // SMS channel so `*_updated_channel` stays truthful about where a fact
          // came from.
          const d = chat.chat_analysis?.custom_analysis_data ?? {}
          await Promise.allSettled([
            d.loan_amount ? upsertLoanAmount(phone, Number(d.loan_amount), "sms") : null,
            d.property_address ? upsertPropertyAddress(phone, String(d.property_address), "sms") : null,
            d.property_type ? upsertPropertyType(phone, String(d.property_type), "sms") : null,
            d.loan_type ? upsertLoanType(phone, String(d.loan_type), "sms") : null,
            d.loan_purpose ? upsertLoanPurpose(phone, String(d.loan_purpose), "sms") : null,
            d.credit_range ? upsertCreditRange(phone, String(d.credit_range), "sms") : null,
            d.timeline ? upsertTimeline(phone, String(d.timeline), "sms") : null,
            d.contact_email ? upsertEmail(phone, String(d.contact_email), "sms") : null,
          ].filter(Boolean) as Promise<void>[])

          console.log(`[retell-preme] SMS memory written for ${phone} (chat ${chatId})`)
        } catch (err) {
          console.error("[retell-preme] Failed to write SMS memory:", err)
        }
        break
      }
    }

    return NextResponse.json({ ok: true })
  } catch (error) {
    console.error("[retell-preme] Webhook error:", error)
    return NextResponse.json({ error: "Internal error" }, { status: 500 })
  }
}

/** Fire-and-forget log to Mission Control */
function logToMC(eventType: string, data: Record<string, unknown>) {
  fetch(`${MC_URL}/api/pipeline/events`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: MC_AUTH,
    },
    body: JSON.stringify({
      entity: "preme",
      event_type: eventType,
      ...data,
    }),
  }).catch(() => {})
}

/**
 * Download a Retell recording and persist it to Supabase Storage.
 * Stores at path: call-recordings/{YYYY-MM}/{callId}.wav
 * Updates the contact_interactions metadata with the permanent storage URL.
 */
async function persistRecording(callId: string, recordingUrl: string) {
  const { createClient } = await import("@supabase/supabase-js")
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) {
    console.warn("[retell-preme] Missing Supabase credentials, skipping recording persistence")
    return
  }

  // Storage and contact_interactions are in the preme schema
  const supabase = createClient(url, key, { db: { schema: "preme" } })

  // 1. Fetch the recording audio from Retell
  const res = await fetch(recordingUrl)
  if (!res.ok) {
    console.error(`[retell-preme] Failed to fetch recording: ${res.status} ${res.statusText}`)
    return
  }
  const audioBuffer = Buffer.from(await res.arrayBuffer())

  // 2. Upload to Supabase Storage bucket "call-recordings"
  const now = new Date()
  const yearMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`
  const storagePath = `${yearMonth}/${callId}.wav`

  const { error: uploadError } = await supabase.storage
    .from("call-recordings")
    .upload(storagePath, audioBuffer, {
      contentType: "audio/wav",
      upsert: true,
    })

  if (uploadError) {
    console.error("[retell-preme] Storage upload failed:", uploadError.message)
    return
  }

  // 3. Get the permanent URL
  const { data: urlData } = supabase.storage
    .from("call-recordings")
    .getPublicUrl(storagePath)
  const permanentUrl = urlData?.publicUrl || null

  // 4. Update contact_interactions metadata with the storage URL
  try {
    const { data: rows } = await supabase
      .from("contact_interactions")
      .select("id, metadata")
      .filter("metadata->>call_id", "eq", callId)
      .eq("channel", "voice")
      .order("created_at", { ascending: false })
      .limit(1)

    if (rows && rows.length > 0) {
      const meta = (rows[0].metadata as Record<string, unknown>) || {}
      await supabase
        .from("contact_interactions")
        .update({
          metadata: {
            ...meta,
            recording_storage_url: permanentUrl,
            recording_storage_path: storagePath,
          },
        })
        .eq("id", rows[0].id)
    }
  } catch (err) {
    // Non-fatal — recording is already saved in storage
    console.error("[retell-preme] Failed to update interaction metadata:", err)
  }

  console.log(`[retell-preme] Recording persisted: ${storagePath}`)
}

/** Auto sales coach review — awaited so Vercel doesn't kill it */
async function triggerCallReview(params: {
  callId: string
  agentId: string
  direction: string
  callerPhone: string
  callerName: string
  durationSeconds: number
  recordingUrl: string | null
  transcript: string
  disconnectReason: string
  leadTemperature: string | null
  leadScore: number | null
  loanType: string | null
  callerIntent: string | null
  callSummary: string | null
  callAt: string
  analysis: Record<string, unknown>
}) {
  // Skip review for very short calls (no-answer, voicemail, etc.)
  if (params.durationSeconds < 30 || !params.transcript) return

  try {
    const { reviewCall, storeReview, applyPromptPatch } = await import("@/lib/call-reviewer")

    const review = await reviewCall({
      transcript: params.transcript,
      direction: params.direction,
      duration_seconds: params.durationSeconds,
      disconnect_reason: params.disconnectReason,
      analysis: params.analysis,
    })

    if (!review) {
      console.error("[call-reviewer] No review generated for", params.callId)
      return
    }

    // Store in Supabase
    await storeReview({
      callId: params.callId,
      agentId: params.agentId,
      direction: params.direction,
      callerPhone: params.callerPhone,
      callerName: params.callerName,
      durationSeconds: params.durationSeconds,
      recordingUrl: params.recordingUrl,
      transcript: params.transcript,
      disconnectReason: params.disconnectReason,
      leadTemperature: params.leadTemperature,
      leadScore: params.leadScore,
      loanType: params.loanType,
      callerIntent: params.callerIntent,
      callSummary: params.callSummary,
      callAt: params.callAt,
      review,
    })

    // Auto-patch prompt for critical/high/moderate issues
    await applyPromptPatch(review, params.callId)

    // Check if compression should run (every 10+ uncompressed reviews)
    try {
      const { shouldCompress, compressLearnings } = await import("@/lib/call-reviewer-compress")
      if (await shouldCompress()) {
        console.log("[call-reviewer] Triggering compression run...")
        const result = await compressLearnings()
        console.log(`[call-reviewer] Compression: ${result.rulesGenerated} core rules from ${result.reviewsCompressed} reviews`)
      }
    } catch (compressErr) {
      console.error("[call-reviewer] Compression check failed (non-fatal):", compressErr)
    }

    console.log(`[call-reviewer] Review complete: ${params.callId} — ${review.total}/110 (${review.severity})`)
  } catch (err) {
    console.error("[call-reviewer] Review failed:", err)
  }
}
