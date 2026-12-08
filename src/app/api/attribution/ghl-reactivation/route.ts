/**
 * /api/attribution/ghl-reactivation
 * GET: Returns eligible contacts for SMS/Email re-activation campaigns (6 campaigns)
 * POST: Sends SMS or Email campaign to selected contacts + records history
 * Admin-only
 */

import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { sql } from '@/lib/db/sql';
import { type LocationKey, isGHLConfigured, getLocations } from '@/lib/integrations/gohighlevel';
import {
    getConversationsIntelligence,
    getLapsedPatients,
    getConsultOnlyPatients,
    getMaintenanceDuePatients,
    getNoShowRecoveryPatients,
    buildUnifiedPhoneMap,
    getRecentOutboundContactIds,
    getV2SmsDndContactIds,
} from '@/lib/integrations/ghl-conversations';
import {
    sendBulkSMS, sendBulkEmail, SMS_TEMPLATES, EMAIL_TEMPLATES,
    sendSMS, sendEmail, renderTemplate, isDNDContact, getV2Config, getContactForSend,
} from '@/lib/integrations/ghl-messaging';
import { hashPhone, hashEmail } from '@/lib/dnd-check';
import { normalizePhone } from '@/lib/integrations/mindbody';
import { getOutreachListHashes, getBonusBlockedHashes } from '@/lib/outreach-list';
import { filterCampaignRecipients, type SkipReason } from '@/lib/campaign-guard';

export const maxDuration = 300; // 5 min — cold-start fetches MindBody + GHL for all 3 locations

const LOCATION_NAMES: Record<LocationKey, string> = {
    decatur: 'Decatur',
    smyrna: 'Smyrna/Vinings',
    kennesaw: 'Kennesaw',
};

function maskPhone(phone: string): string {
    return phone.length > 4
        ? phone.slice(0, -4).replace(/\d/g, '*') + phone.slice(-4)
        : '****';
}

function buildForecast(
    contacts: { monetaryValue?: number; achievabilityScore?: number }[],
    responseRate: number,
) {
    const targetCount = contacts.length;
    const smsCostPerMessage = 0.02;
    const estimatedCost = targetCount * smsCostPerMessage;
    const predictedResponses = Math.round(targetCount * responseRate);
    const bookingRate = 0.35;
    const predictedBookings = Math.round(predictedResponses * bookingRate);
    const avgTreatmentValue = contacts.length > 0
        ? contacts.reduce((sum, c) => sum + (c.monetaryValue || 500), 0) / contacts.length
        : 500;
    const projectedRevenue = Math.round(predictedBookings * avgTreatmentValue);
    const projectedROI = estimatedCost > 0 ? Math.round((projectedRevenue - estimatedCost) / estimatedCost) : 0;
    const avgAchievability = contacts.length > 0
        ? Math.round(contacts.reduce((sum, c) => sum + (c.achievabilityScore || 50), 0) / contacts.length)
        : 0;

    return {
        targetContacts: targetCount,
        estimatedCost: Math.round(estimatedCost * 100) / 100,
        predictedResponseRate: Math.round(responseRate * 100),
        predictedResponses,
        predictedBookings,
        projectedRevenue,
        projectedROI,
        avgAchievabilityScore: avgAchievability,
        // Assumptions behind the projection, shown next to it in the UI.
        assumedBookingRate: Math.round(bookingRate * 100),
        assumedAvgValue: Math.round(avgTreatmentValue),
    };
}

/**
 * Get phone hashes contacted in the last 30 days (global cooldown).
 */
async function getRecentlyContactedHashes(): Promise<Set<string>> {
    try {
        const result = await sql`
            SELECT DISTINCT phone_hash FROM campaign_contacts
            WHERE sent_at > NOW() - INTERVAL '30 days'
            AND status = 'sent'
            AND phone_hash IS NOT NULL
        `;
        return new Set(result.rows.map(r => r.phone_hash));
    } catch {
        return new Set(); // Table may not exist yet
    }
}

/**
 * Phone hashes sent a MAINTENANCE reminder in the last 90 days — so a patient gets
 * at most one reminder per treatment cycle (windows are multiple weeks long).
 */
async function getMaintenanceCooldownHashes(): Promise<Set<string>> {
    try {
        const result = await sql`
            SELECT DISTINCT phone_hash FROM campaign_contacts
            WHERE sent_at > NOW() - INTERVAL '90 days'
              AND status = 'sent'
              AND phone_hash IS NOT NULL
              AND run_id IN (SELECT run_id FROM campaign_runs WHERE segment = 'maintenance')
        `;
        return new Set(result.rows.map(r => r.phone_hash));
    } catch {
        return new Set();
    }
}

/**
 * Get last campaign run per segment.
 */
async function getLastCampaignRuns(): Promise<Record<string, { runAt: string; totalSent: number; channel: string }>> {
    try {
        const result = await sql`
            SELECT DISTINCT ON (segment) segment, run_at, total_sent, channel
            FROM campaign_runs
            ORDER BY segment, run_at DESC
        `;
        const runs: Record<string, { runAt: string; totalSent: number; channel: string }> = {};
        for (const r of result.rows) {
            runs[r.segment] = { runAt: r.run_at, totalSent: r.total_sent, channel: r.channel };
        }
        return runs;
    } catch {
        return {};
    }
}

type ContactEntry = {
    contactId: string;
    contactName: string;
    firstName: string;
    phone: string;
    email?: string;
    maskedPhone: string;
    locationKey: LocationKey;
    locationName: string;
    stageName: string;
    monetaryValue: number;
    daysSinceOutreach: number;
    achievabilityScore: number;
    riskLevel: 'needs-outreach' | 'going-cold' | 'abandoned';
    tags: string[];
    mbRevenue?: number;
    mbLastVisit?: string;
    serviceName?: string;
    lastTreatmentType?: string;
};

/**
 * Apply 30-day global cooldown: remove contacts whose phone hash was contacted recently.
 */
function applyCooldown(
    contacts: ContactEntry[],
    recentHashes: Set<string>,
): { filtered: ContactEntry[]; cooldownExcluded: number } {
    if (recentHashes.size === 0) return { filtered: contacts, cooldownExcluded: 0 };
    const filtered = contacts.filter(c => {
        const ph = hashPhone(c.phone);
        return !recentHashes.has(ph);
    });
    return { filtered, cooldownExcluded: contacts.length - filtered.length };
}

/**
 * Apply 7-day outbound message cooldown: remove contacts who received an outbound
 * message (SMS/email) via GHL within the last 7 days.
 */
function applyOutboundCooldown(
    contacts: ContactEntry[],
    recentOutboundIds: Set<string>,
): { filtered: ContactEntry[]; outboundExcluded: number } {
    if (recentOutboundIds.size === 0) return { filtered: contacts, outboundExcluded: 0 };
    const filtered = contacts.filter(c => !recentOutboundIds.has(c.contactId));
    return { filtered, outboundExcluded: contacts.length - filtered.length };
}

/**
 * Apply v2 per-channel SMS DND check. The v1 pipeline API only returns the global
 * `dnd` boolean — misses contacts with per-channel DND (e.g. "Text Messages" only).
 * This calls v2 API to check `dndSettings.SMS.status` for each contact.
 */
const V2_DND_CHECK_LIMIT = 200; // Cap v2 API calls to avoid Vercel 60s timeout

async function applyV2SmsDnd(
    contacts: ContactEntry[],
): Promise<{ filtered: ContactEntry[]; v2DndFiltered: number }> {
    if (contacts.length === 0) return { filtered: contacts, v2DndFiltered: 0 };
    // Only check DND for first N contacts — v2 API calls are expensive (~1 per contact)
    const toCheck = contacts.slice(0, V2_DND_CHECK_LIMIT);
    const passThrough = contacts.slice(V2_DND_CHECK_LIMIT);
    const smsDndIds = await getV2SmsDndContactIds(
        toCheck.map(c => ({ contactId: c.contactId, locationKey: c.locationKey })),
    );
    if (smsDndIds.size === 0) return { filtered: contacts, v2DndFiltered: 0 };
    const checkedFiltered = toCheck.filter(c => !smsDndIds.has(c.contactId));
    return { filtered: [...checkedFiltered, ...passThrough], v2DndFiltered: toCheck.length - checkedFiltered.length };
}

export async function GET(req: NextRequest) {
    const session = await getServerSession(authOptions);
    if (!session?.user?.email) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const user = session.user as Record<string, unknown>;
    if (user.isAdmin !== true) {
        return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }
    if (!isGHLConfigured()) {
        return NextResponse.json({ error: 'GoHighLevel not configured' }, { status: 503 });
    }

    const locationParam = req.nextUrl.searchParams.get('location') as LocationKey | null;
    const segment = req.nextUrl.searchParams.get('segment') || 'pipeline-followup';
    const treatmentParam = req.nextUrl.searchParams.get('treatment') || undefined;
    const actionParam = req.nextUrl.searchParams.get('action');

    // Return available treatments for dropdown (no auth beyond session check above)
    if (actionParam === 'treatments') {
        try {
            const { getAvailableTreatments } = await import('@/lib/integrations/mindbody-sync');
            const treatments = await getAvailableTreatments();
            return NextResponse.json({ treatments });
        } catch {
            return NextResponse.json({ treatments: [] });
        }
    }

    try {
        // Fetch cooldown hashes, last campaign runs, and outbound cooldown in parallel
        const [campaignHashes, lastRuns, recentOutboundIds, outreachHashes] = await Promise.all([
            getRecentlyContactedHashes(),
            getLastCampaignRuns(),
            getRecentOutboundContactIds(14),
            // Patients on the bonus dashboard's call list belong to it; they
            // count as cooled down here. If the list cannot be read the page
            // still loads, and the send below refuses instead.
            getOutreachListHashes().catch(e => {
                console.warn('[ghl-reactivation] outreach list unavailable:', e);
                return new Set<string>();
            }),
        ]);
        const recentHashes = new Set([...campaignHashes, ...outreachHashes]);

        // ── Campaign 2: Consulted, Not Treated ──
        if (segment === 'consult-only') {
            const consultOnly = await getConsultOnlyPatients(locationParam || undefined);
            const sendable = consultOnly.filter(c => c.ghlContactId);
            const phoneMap = await buildUnifiedPhoneMap(locationParam || undefined);
            const noDND = sendable.filter(c => {
                const normalized = normalizePhone(c.phone);
                const entry = phoneMap.get(normalized);
                return !entry?.dnd;
            });
            const contacts: ContactEntry[] = noDND.map(c => ({
                contactId: c.ghlContactId!,
                contactName: c.ghlContactName || `${c.firstName} ${c.lastName}`.trim(),
                firstName: c.firstName,
                phone: c.phone,
                email: phoneMap.get(normalizePhone(c.phone))?.contactEmail || '',
                maskedPhone: maskPhone(c.phone),
                locationKey: c.locationKey || locationParam || 'decatur' as LocationKey,
                locationName: LOCATION_NAMES[c.locationKey || locationParam || 'decatur' as LocationKey] || 'Chin Up!',
                stageName: `Consulted — ${c.consultService}`,
                monetaryValue: 500,
                daysSinceOutreach: Math.floor((Date.now() - new Date(c.consultDate).getTime()) / 86400000),
                achievabilityScore: 70,
                riskLevel: 'going-cold' as const,
                tags: phoneMap.get(normalizePhone(c.phone))?.tags || [],
            }));

            const { filtered: afterCooldown, cooldownExcluded } = applyCooldown(contacts, recentHashes);
            const { filtered: afterOutbound, outboundExcluded } = applyOutboundCooldown(afterCooldown, recentOutboundIds);
            const { filtered, v2DndFiltered } = await applyV2SmsDnd(afterOutbound);

            return NextResponse.json({
                contacts: filtered,
                totalEligible: filtered.length,
                segment,
                forecast: buildForecast(filtered, 0.22),
                templates: SMS_TEMPLATES,
                emailTemplates: EMAIL_TEMPLATES,
                dndFiltered: (sendable.length - noDND.length) + v2DndFiltered,
                cooldownExcluded,
                outboundExcluded,
                lastCampaign: lastRuns[segment] || null,
                source: 'patient-appointments',
            });
        }

        // ── Campaign: Maintenance Due (proactive re-treatment reminders) ──
        if (segment === 'maintenance') {
            const duePatients = await getMaintenanceDuePatients(locationParam || undefined);
            const holdoutCount = duePatients.filter(c => c.ghlContactId && c.holdout).length;
            const sendable = duePatients.filter(c => c.ghlContactId && !c.holdout); // exclude ~12% control group
            const phoneMap = await buildUnifiedPhoneMap(locationParam || undefined);
            const maintenanceCooldown = await getMaintenanceCooldownHashes();
            const noDND = sendable.filter(c => {
                const normalized = normalizePhone(c.phone);
                const entry = phoneMap.get(normalized);
                if (entry?.dnd) return false;
                if (maintenanceCooldown.has(hashPhone(c.phone))) return false; // one reminder per cycle
                return true;
            });
            const contacts: ContactEntry[] = noDND.map(c => ({
                contactId: c.ghlContactId!,
                contactName: c.ghlContactName || `${c.firstName} ${c.lastName}`.trim(),
                firstName: c.firstName,
                phone: c.phone,
                email: phoneMap.get(normalizePhone(c.phone))?.contactEmail || '',
                maskedPhone: maskPhone(c.phone),
                locationKey: c.locationKey || locationParam || 'decatur' as LocationKey,
                locationName: LOCATION_NAMES[c.locationKey || locationParam || 'decatur' as LocationKey] || 'Chin Up!',
                stageName: `Due — ${c.treatment}`,
                monetaryValue: c.totalRevenue || 350,
                daysSinceOutreach: c.daysSince,
                achievabilityScore: 75,
                riskLevel: 'going-cold' as const,
                tags: phoneMap.get(normalizePhone(c.phone))?.tags || [],
                lastTreatmentType: c.treatmentDisplay, // {{lastService}} token source
            }));

            const { filtered: afterCooldown, cooldownExcluded } = applyCooldown(contacts, recentHashes);
            const { filtered: afterOutbound, outboundExcluded } = applyOutboundCooldown(afterCooldown, recentOutboundIds);
            const { filtered, v2DndFiltered } = await applyV2SmsDnd(afterOutbound);

            return NextResponse.json({
                contacts: filtered,
                totalEligible: filtered.length,
                segment,
                forecast: buildForecast(filtered, 0.22),
                templates: SMS_TEMPLATES,
                emailTemplates: EMAIL_TEMPLATES,
                dndFiltered: (sendable.length - noDND.length) + v2DndFiltered,
                cooldownExcluded,
                outboundExcluded,
                holdoutControl: holdoutCount, // ~12% held back to measure booking lift
                lastCampaign: lastRuns[segment] || null,
                source: 'patient-sales',
            });
        }

        // ── Campaign: No-Show / Cancellation Recovery (same-week rebook nudge) ──
        if (segment === 'no-show-recovery') {
            const recovery = await getNoShowRecoveryPatients(locationParam || undefined, 14);
            const sendable = recovery.filter(c => c.ghlContactId);
            const phoneMap = await buildUnifiedPhoneMap(locationParam || undefined);
            const noDND = sendable.filter(c => {
                const entry = phoneMap.get(normalizePhone(c.phone));
                return !entry?.dnd;
            });
            const contacts: ContactEntry[] = noDND.map(c => ({
                contactId: c.ghlContactId!,
                contactName: c.ghlContactName || `${c.firstName} ${c.lastName}`.trim(),
                firstName: c.firstName,
                phone: c.phone,
                email: phoneMap.get(normalizePhone(c.phone))?.contactEmail || '',
                maskedPhone: maskPhone(c.phone),
                locationKey: c.locationKey || locationParam || 'decatur' as LocationKey,
                locationName: LOCATION_NAMES[c.locationKey || locationParam || 'decatur' as LocationKey] || 'Chin Up!',
                stageName: `${c.missedStatus === 'Cancelled' ? 'Cancelled' : 'No-show'} ${c.daysSince}d ago${c.serviceName ? ` — ${c.serviceName}` : ''}`,
                monetaryValue: c.totalRevenue || 350,
                daysSinceOutreach: c.daysSince,
                achievabilityScore: 80, // already booked once — high intent
                riskLevel: 'going-cold' as const,
                tags: phoneMap.get(normalizePhone(c.phone))?.tags || [],
            }));

            const { filtered: afterCooldown, cooldownExcluded } = applyCooldown(contacts, recentHashes);
            const { filtered: afterOutbound, outboundExcluded } = applyOutboundCooldown(afterCooldown, recentOutboundIds);
            const { filtered, v2DndFiltered } = await applyV2SmsDnd(afterOutbound);

            return NextResponse.json({
                contacts: filtered,
                totalEligible: filtered.length,
                segment,
                forecast: buildForecast(filtered, 0.20),
                templates: SMS_TEMPLATES,
                emailTemplates: EMAIL_TEMPLATES,
                dndFiltered: (sendable.length - noDND.length) + v2DndFiltered,
                cooldownExcluded,
                outboundExcluded,
                lastCampaign: lastRuns[segment] || null,
                source: 'patient-appointments',
            });
        }

        // Campaigns cut 2026-07-15 (data-driven, see PLAN.md readout):
        // 'ghost' + 're-engage-ghost' + 'never-booked' never ran; 'lapsed-winback'
        // booked 0.6% in 30d and has been dormant since 5/5.

        // ── Conversation-Based Segments (replace pipeline-followup) ──
        // These segments use conversation lifecycle stages as the primary signal
        if (segment === 'untouched' || segment === 'attempted-no-reply' || segment === 'quoted-followup') {
            const intelligence = await getConversationsIntelligence({
                locationFilter: locationParam || undefined,
            });

            // Filter by lifecycle stage based on segment
            const eligible = intelligence.engagementGaps.filter(g => {
                if (!g.engagement?.phone) return false;
                if (g.engagement?.isDND) return false;
                if (g.mindbodyMatch?.isActive) return false;

                if (segment === 'untouched') {
                    return g.engagement.lifecycleStage === 'untouched';
                }
                if (segment === 'attempted-no-reply') {
                    return g.engagement.lifecycleStage === 'attempted' && g.daysSinceOutreach >= 7;
                }
                if (segment === 'quoted-followup') {
                    return g.engagement.lifecycleStage === 'quoted' && g.daysSinceOutreach >= 7;
                }
                return false;
            });

            const responseRates: Record<string, number> = {
                'untouched': 0.10,
                'attempted-no-reply': 0.08,
                'quoted-followup': 0.25,
            };

            const contacts: ContactEntry[] = eligible.map(g => ({
                contactId: g.opportunity.contactId,
                contactName: g.opportunity.contactName,
                firstName: g.opportunity.contactName?.split(' ')[0] || '',
                phone: g.engagement?.phone || '',
                email: g.opportunity.contactEmail || '',
                maskedPhone: maskPhone(g.engagement?.phone || ''),
                locationKey: g.locationKey as LocationKey,
                locationName: g.locationName,
                stageName: `${g.engagement.lifecycleStage} — ${g.stageName}`,
                monetaryValue: g.monetaryValue,
                daysSinceOutreach: g.daysSinceOutreach,
                achievabilityScore: g.achievabilityScore,
                riskLevel: g.riskLevel as ContactEntry['riskLevel'],
                tags: [] as string[],
            }));

            const { filtered: afterCooldown, cooldownExcluded } = applyCooldown(contacts, recentHashes);
            const { filtered: afterOutbound, outboundExcluded } = applyOutboundCooldown(afterCooldown, recentOutboundIds);
            const { filtered, v2DndFiltered } = await applyV2SmsDnd(afterOutbound);

            return NextResponse.json({
                contacts: filtered,
                totalEligible: filtered.length,
                segment,
                forecast: buildForecast(filtered, responseRates[segment] || 0.12),
                templates: SMS_TEMPLATES,
                emailTemplates: EMAIL_TEMPLATES,
                dndFiltered: intelligence.summary.dndFiltered + v2DndFiltered,
                cooldownExcluded,
                outboundExcluded,
                lastCampaign: lastRuns[segment] || null,
                source: 'ghl-conversations',
            });
        }

        // ── Campaigns 3-4: Lapsed Patient Segments (VIP + Long-Lapsed only) ──
        if (segment === 'lapsed-vip' || segment === 'lapsed-long') {
            const minDays = segment === 'lapsed-vip' ? 120 : 180;
            const lapsedPatients = await getLapsedPatients(minDays, locationParam || undefined, treatmentParam);
            if (!Array.isArray(lapsedPatients)) {
                throw new Error(`getLapsedPatients(${minDays}) returned ${typeof lapsedPatients} (${Object.prototype.toString.call(lapsedPatients)}), expected array`);
            }

            let filtered = lapsedPatients;
            if (segment === 'lapsed-vip') {
                filtered = lapsedPatients.filter(p =>
                    p.totalRevenue >= 500 && p.daysSinceLastVisit >= 120 && p.daysSinceLastVisit <= 365
                );
            }

            // Phone-level dedup
            const seenPhones = new Set<string>();
            filtered = filtered.filter(p => {
                const normalized = normalizePhone(p.phone);
                if (seenPhones.has(normalized)) return false;
                seenPhones.add(normalized);
                return true;
            });

            // GHL-matched + DND check
            const phoneMap = await buildUnifiedPhoneMap(locationParam || undefined);
            const sendable = filtered.filter(p => {
                if (!p.ghlContactId) return false;
                const normalized = normalizePhone(p.phone);
                const entry = phoneMap.get(normalized);
                if (entry?.dnd) return false;
                return true;
            });

            const contacts: ContactEntry[] = sendable.map(p => ({
                contactId: p.ghlContactId!,
                contactName: p.ghlContactName || `${p.firstName} ${p.lastName}`.trim(),
                firstName: p.firstName,
                phone: p.phone,
                email: p.email || phoneMap.get(normalizePhone(p.phone))?.contactEmail || '',
                maskedPhone: maskPhone(p.phone),
                locationKey: p.locationKey || locationParam || 'decatur' as LocationKey,
                locationName: LOCATION_NAMES[p.locationKey || locationParam || 'decatur' as LocationKey] || 'Chin Up!',
                stageName: `Patient history — ${p.segment}`,
                monetaryValue: p.totalRevenue,
                daysSinceOutreach: p.daysSinceLastVisit,
                achievabilityScore: p.daysSinceLastVisit < 180 ? 55 : 30,
                riskLevel: 'abandoned' as const,
                tags: phoneMap.get(normalizePhone(p.phone))?.tags || [],
                mbRevenue: p.totalRevenue,
                mbLastVisit: p.lastSaleDate,
            }));

            const responseRate = segment === 'lapsed-vip' ? 0.22 : 0.06;
            const { filtered: afterCooldown, cooldownExcluded } = applyCooldown(contacts, recentHashes);
            const { filtered: afterOutbound, outboundExcluded } = applyOutboundCooldown(afterCooldown, recentOutboundIds);
            const { filtered: finalFiltered, v2DndFiltered } = await applyV2SmsDnd(afterOutbound);

            return NextResponse.json({
                contacts: finalFiltered,
                totalEligible: finalFiltered.length,
                segment,
                forecast: buildForecast(finalFiltered, responseRate),
                templates: SMS_TEMPLATES,
                emailTemplates: EMAIL_TEMPLATES,
                dndFiltered: (filtered.filter(p => p.ghlContactId).length - sendable.length) + v2DndFiltered,
                cooldownExcluded,
                outboundExcluded,
                lastCampaign: lastRuns[segment] || null,
                source: 'patient-records',
            });
        }

        // ── Campaign 8: Treatment-Specific Lapsed (90+ days, filtered by treatment type) ──
        if (segment === 'lapsed-treatment') {
            if (!treatmentParam) {
                return NextResponse.json({ error: 'treatment parameter required for lapsed-treatment segment', contacts: [], totalEligible: 0 }, { status: 400 });
            }

            const lapsedPatients = await getLapsedPatients(90, locationParam || undefined, treatmentParam);
            if (!Array.isArray(lapsedPatients)) {
                throw new Error(`getLapsedPatients(90) returned ${typeof lapsedPatients} (${Object.prototype.toString.call(lapsedPatients)}), expected array`);
            }

            // Phone-level dedup
            const seenPhones = new Set<string>();
            let filtered = lapsedPatients.filter(p => {
                const normalized = normalizePhone(p.phone);
                if (seenPhones.has(normalized)) return false;
                seenPhones.add(normalized);
                return true;
            });

            // GHL-matched + DND check
            const phoneMap = await buildUnifiedPhoneMap(locationParam || undefined);
            const sendable = filtered.filter(p => {
                if (!p.ghlContactId) return false;
                const normalized = normalizePhone(p.phone);
                const entry = phoneMap.get(normalized);
                if (entry?.dnd) return false;
                return true;
            });

            const contacts: ContactEntry[] = sendable.map(p => ({
                contactId: p.ghlContactId!,
                contactName: p.ghlContactName || `${p.firstName} ${p.lastName}`.trim(),
                firstName: p.firstName,
                phone: p.phone,
                email: p.email || phoneMap.get(normalizePhone(p.phone))?.contactEmail || '',
                maskedPhone: maskPhone(p.phone),
                locationKey: p.locationKey || locationParam || 'decatur' as LocationKey,
                locationName: LOCATION_NAMES[p.locationKey || locationParam || 'decatur' as LocationKey] || 'Chin Up!',
                stageName: `${treatmentParam} — ${p.segment}`,
                monetaryValue: p.totalRevenue,
                daysSinceOutreach: p.daysSinceLastVisit,
                achievabilityScore: p.daysSinceLastVisit < 180 ? 50 : 25,
                riskLevel: 'going-cold' as const,
                tags: phoneMap.get(normalizePhone(p.phone))?.tags || [],
                mbRevenue: p.totalRevenue,
                mbLastVisit: p.lastSaleDate,
                lastTreatmentType: p.lastTreatmentType,
            }));

            const { filtered: afterCooldown, cooldownExcluded } = applyCooldown(contacts, recentHashes);
            const { filtered: afterOutbound, outboundExcluded } = applyOutboundCooldown(afterCooldown, recentOutboundIds);
            const { filtered: finalFiltered, v2DndFiltered } = await applyV2SmsDnd(afterOutbound);

            return NextResponse.json({
                contacts: finalFiltered,
                totalEligible: finalFiltered.length,
                segment,
                treatment: treatmentParam,
                forecast: buildForecast(finalFiltered, 0.15),
                templates: SMS_TEMPLATES,
                emailTemplates: EMAIL_TEMPLATES,
                dndFiltered: (filtered.filter(p => p.ghlContactId).length - sendable.length) + v2DndFiltered,
                cooldownExcluded,
                outboundExcluded,
                lastCampaign: lastRuns[segment] || null,
                source: 'patient-records',
            });
        }

        return NextResponse.json({ error: `Unknown segment: ${segment}`, contacts: [], totalEligible: 0 }, { status: 400 });

    } catch (error: unknown) {
        const stack = error instanceof Error ? error.stack : undefined;
        console.error('[ghl-reactivation] Error for segment', req.nextUrl.searchParams.get('segment'), ':', error, stack);
        const message = error instanceof Error ? error.message : 'Failed to fetch eligible contacts';
        return NextResponse.json({ error: message, stack: process.env.NODE_ENV !== 'production' ? stack : undefined }, { status: 500 });
    }
}

export async function POST(req: NextRequest) {
    const session = await getServerSession(authOptions);
    if (!session?.user?.email) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const user = session.user as Record<string, unknown>;
    if (user.isAdmin !== true) {
        return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }

    try {
        const body = await req.json();

        // ── Test Send Mode ──
        if (body.testMode) {
            const { channel, message, locationKey, testPhone, testEmail, subject } = body as {
                testMode: true;
                channel: 'sms' | 'email';
                message: string;
                locationKey: LocationKey;
                testPhone?: string;
                testEmail?: string;
                subject?: string;
            };

            if (!message) return NextResponse.json({ error: 'Message is required' }, { status: 400 });
            if (!locationKey) return NextResponse.json({ error: 'Location is required' }, { status: 400 });

            // Render template with admin defaults
            const rendered = renderTemplate(message, {
                firstName: 'Sam',
                locationName: LOCATION_NAMES[locationKey] || 'Chin Up!',
            });

            // Find test contact via v2 contacts search
            const phone = testPhone || '4046685785';
            const emailAddr = testEmail || 'saziz112@gmail.com';
            const searchQuery = channel === 'sms' ? phone.replace(/\D/g, '') : emailAddr;

            const allLocs = getLocations();
            // Try selected location first, then others
            const selectedLoc = allLocs.find(l => l.key === locationKey);
            const orderedLocs = selectedLoc
                ? [selectedLoc, ...allLocs.filter(l => l.key !== locationKey)]
                : allLocs;

            let foundContactId = '';
            let foundContactName = '';
            let foundLocKey: LocationKey = locationKey;

            for (const loc of orderedLocs) {
                try {
                    const res = await fetch(
                        `https://services.leadconnectorhq.com/contacts/?locationId=${loc.locationId}&query=${encodeURIComponent(searchQuery)}&limit=1`,
                        { headers: { 'Authorization': `Bearer ${loc.apiKey}`, 'Version': '2021-07-28' } },
                    );
                    if (res.ok) {
                        const data = await res.json();
                        const contact = data.contacts?.[0];
                        if (contact?.id) {
                            foundContactId = contact.id;
                            foundContactName = contact.name || contact.contactName || `${contact.firstName || ''} ${contact.lastName || ''}`.trim() || 'Test';
                            foundLocKey = loc.key;
                            break;
                        }
                    }
                } catch { /* try next location */ }
            }

            if (!foundContactId) {
                return NextResponse.json({
                    error: `Contact not found in any GHL location for ${channel === 'sms' ? `phone ${phone}` : `email ${emailAddr}`}. Add yourself as a contact in GHL first.`,
                }, { status: 404 });
            }

            // Get PIT for the location where contact was found (needed for v2 messaging)
            const pitEnvMap: Record<LocationKey, string> = {
                decatur: 'GHL_PIT_DECATUR',
                smyrna: 'GHL_PIT_SMYRNA',
                kennesaw: 'GHL_PIT_KENNESAW',
            };
            const locIdEnvMap: Record<LocationKey, string> = {
                decatur: 'GHL_LOCATION_ID_DECATUR',
                smyrna: 'GHL_LOCATION_ID_SMYRNA',
                kennesaw: 'GHL_LOCATION_ID_KENNESAW',
            };
            const pit = process.env[pitEnvMap[foundLocKey]] || '';
            const locId = process.env[locIdEnvMap[foundLocKey]] || '';

            if (channel === 'sms') {
                const result = await sendSMS(locId, pit, foundContactId, rendered);
                return NextResponse.json({
                    testMode: true,
                    channel: 'sms',
                    recipient: phone,
                    contactId: foundContactId,
                    contactName: foundContactName,
                    renderedMessage: rendered,
                    ...result,
                });
            } else {
                const result = await sendEmail(locId, pit, foundContactId, rendered, subject || 'Chin Up! Aesthetics');
                return NextResponse.json({
                    testMode: true,
                    channel: 'email',
                    recipient: emailAddr,
                    contactId: foundContactId,
                    contactName: foundContactName,
                    renderedMessage: rendered,
                    ...result,
                });
            }
        }

        // ── Bulk Campaign Send ──
        const {
            contactIds,
            message,
            locationKey,
            contacts: contactsData,
            channel = 'sms',
            segment,
            subject,
            variantId,
        }: {
            contactIds: string[];
            message: string;
            locationKey: LocationKey;
            contacts: { contactId: string; contactName: string; firstName: string; phone: string; email?: string; tags: string[]; lastTreatmentType?: string; daysSinceOutreach?: number }[];
            channel?: 'sms' | 'email';
            segment?: string;
            subject?: string;
            variantId?: string;
        } = body;

        if (!contactIds || contactIds.length === 0) {
            return NextResponse.json({ error: 'No contacts selected' }, { status: 400 });
        }
        if (!message || message.trim().length === 0) {
            return NextResponse.json({ error: 'Message is required' }, { status: 400 });
        }
        if (!locationKey) {
            return NextResponse.json({ error: 'Location is required' }, { status: 400 });
        }

        // Email cap: max 50 per run
        const MAX_EMAIL_PER_RUN = 50;
        let effectiveContactIds = contactIds;
        let emailCapped = false;
        if (channel === 'email' && contactIds.length > MAX_EMAIL_PER_RUN) {
            effectiveContactIds = contactIds.slice(0, MAX_EMAIL_PER_RUN);
            emailCapped = true;
        }
        if (channel === 'sms' && contactIds.length > 200) {
            return NextResponse.json({ error: 'Maximum 200 contacts per SMS campaign' }, { status: 400 });
        }

        // ── SMS: re-check on the server, then record each text as it goes ──
        // The page's contact list is never trusted. Phones, tags and DND come
        // from GHL now, and the guard runs at send time.
        let smsResult: Awaited<ReturnType<typeof sendBulkSMS>> | null = null;
        let smsRunId: string | null = null;
        let guardSkipped: Record<SkipReason | 'lookup_failed', number> | null = null;
        if (channel === 'sms') {
            if (!getV2Config(locationKey)) {
                return NextResponse.json({ error: 'Location not configured', sent: 0, failed: 0, skipped: 0, results: [] }, { status: 400 });
            }
            const clientById = new Map((contactsData || []).map(c => [c.contactId, c]));
            const ids = [...new Set(effectiveContactIds)];
            const loaded: { contactId: string; contactName: string; firstName: string; phone: string; tags: string[]; dnd: boolean; lastTreatmentType?: string; daysSinceOutreach?: number }[] = [];
            let lookupFailed = 0;
            for (let i = 0; i < ids.length; i += 5) {
                const batch = await Promise.all(ids.slice(i, i + 5).map(id => getContactForSend(locationKey, id).catch(() => null)));
                batch.forEach((g, j) => {
                    const id = ids[i + j];
                    if (!g) { lookupFailed++; return; } // can't confirm phone/DND: never send
                    const client = clientById.get(id);
                    const dnd = g.smsDnd || isDNDContact(g.tags, g.phone);
                    loaded.push({
                        contactId: id,
                        contactName: `${g.firstName} ${g.lastName}`.trim() || client?.contactName || id,
                        firstName: g.firstName,
                        phone: g.phone,
                        tags: g.tags,
                        dnd,
                        lastTreatmentType: client?.lastTreatmentType,
                        daysSinceOutreach: client?.daysSinceOutreach,
                    });
                });
            }

            let onCallList: Set<string>, bonusBlocked: Set<string>, recentlyCampaigned: Set<string>;
            try {
                [onCallList, bonusBlocked] = await Promise.all([getOutreachListHashes(), getBonusBlockedHashes()]);
                const cooldown = await sql`
                    SELECT DISTINCT phone_hash FROM campaign_contacts
                    WHERE status = 'sent' AND phone_hash IS NOT NULL AND sent_at > NOW() - INTERVAL '30 days'
                `;
                recentlyCampaigned = new Set(cooldown.rows.map(r => r.phone_hash as string));
            } catch (e) {
                console.error('[ghl-reactivation] recipient check failed:', e);
                return NextResponse.json({
                    error: "Couldn't check who we've texted recently, so nothing was sent.",
                    sent: 0, failed: 0, skipped: 0, results: [],
                }, { status: 503 });
            }

            const { send, skipped } = filterCampaignRecipients(loaded, { onCallList, bonusBlocked, recentlyCampaigned }, hashPhone);
            guardSkipped = { call_list: 0, bonus_recent: 0, campaign_cooldown: 0, no_phone: 0, duplicate_phone: 0, lookup_failed: lookupFailed };
            for (const s of skipped) guardSkipped[s.reason]++;
            if (send.length === 0) {
                return NextResponse.json({
                    error: 'Nobody was left to text after the recent-contact checks, so nothing was sent.'
                        + (lookupFailed ? ` ${lookupFailed} couldn't be looked up in GHL.` : ''),
                    guardSkipped, callListSkipped: guardSkipped.call_list,
                    sent: 0, failed: 0, skipped: skipped.length + lookupFailed, results: [],
                }, { status: 400 });
            }

            // Run row first, so every text can be recorded the moment it goes out.
            const segmentLabel = segment ? (SMS_TEMPLATES[segment]?.label || segment) : 'unknown';
            try {
                const run = await sql`
                    INSERT INTO campaign_runs (segment, segment_label, channel, location_key, total_targeted, total_sent, total_failed, total_skipped, message_template_key, run_by)
                    VALUES (${segment || 'unknown'}, ${segmentLabel}, ${channel}, ${locationKey}, ${send.length}, 0, 0, 0, ${segment || 'custom'}, ${session.user.email})
                    RETURNING run_id
                `;
                smsRunId = run.rows[0]?.run_id ?? null;
            } catch (e) {
                console.error('[ghl-reactivation] campaign run insert failed:', e);
            }
            if (!smsRunId) {
                return NextResponse.json({ error: "Couldn't start the campaign record, so nothing was sent.", sent: 0, failed: 0, skipped: 0, results: [] }, { status: 500 });
            }
            const runId = smsRunId;
            console.log(`[ghl-reactivation] POST: channel=${channel}, location=${locationKey}, segment=${segment}, contactIds=${effectiveContactIds.length}, matched=${send.length}`);
            const byId = new Map(send.map(c => [c.contactId, c]));

            smsResult = await sendBulkSMS(
                locationKey,
                send.map(c => ({ ...c, lastService: c.lastTreatmentType })),
                message,
                LOCATION_NAMES[locationKey] || 'Chin Up!',
                async (r) => {
                    const c = byId.get(r.contactId);
                    const insert = () => sql`
                        INSERT INTO campaign_contacts (run_id, contact_id, phone_hash, email_hash, location_key, channel, status, error_message, holdout, treatment, cadence_days, variant_id)
                        VALUES (${runId}, ${r.contactId}, ${c?.phone ? hashPhone(c.phone) : null}, ${null}, ${locationKey}, ${channel}, ${r.success ? 'sent' : 'failed'}, ${r.error?.slice(0, 200) || null}, false, ${c?.lastTreatmentType || null}, ${c?.daysSinceOutreach ?? null}, ${variantId || null})
                    `;
                    try { await insert(); } catch { await insert(); } // one retry; sendBulkSMS logs a second failure
                },
            );
        }

        let callListSkipped = 0;
        let selectedContacts: typeof contactsData = [];
        if (channel === 'email') {
            // Never text someone on the bonus dashboard's call list (Sam,
            // 2026-10-01). Checked again here because the list moves daily and the
            // page may have been loaded hours ago. No list, no send.
            let outreachHashes: Set<string>;
            try {
                outreachHashes = await getOutreachListHashes();
            } catch (e) {
                console.error('[ghl-reactivation] outreach list check failed:', e);
                return NextResponse.json({
                    error: "Couldn't check the lapsed-patient call list, so nothing was sent. Try again in a minute.",
                    sent: 0, failed: 0, skipped: 0, results: [],
                }, { status: 503 });
            }
            const chosen = contactsData.filter(c => effectiveContactIds.includes(c.contactId));
            const onCallList = (c: { phone: string }) => !!c.phone && outreachHashes.has(hashPhone(c.phone));
            selectedContacts = chosen.filter(c => !onCallList(c));
            callListSkipped = chosen.length - selectedContacts.length;
            if (callListSkipped) {
                console.log(`[ghl-reactivation] skipping ${callListSkipped} on the outreach call list`);
            }
            if (chosen.length > 0 && selectedContacts.length === 0) {
                return NextResponse.json({
                    error: `All ${chosen.length} selected patients are on the lapsed-patient call list, so nothing was sent.`,
                    sent: 0, failed: 0, skipped: callListSkipped, results: [],
                }, { status: 400 });
            }

            console.log(`[ghl-reactivation] POST: channel=${channel}, location=${locationKey}, segment=${segment}, contactIds=${effectiveContactIds.length}, matched=${selectedContacts.length}`);

            if (selectedContacts.length === 0) {
                return NextResponse.json({
                    error: `No contacts matched. Sent ${effectiveContactIds.length} IDs but none found in contacts payload.`,
                    sent: 0, failed: 0, skipped: 0, results: [],
                }, { status: 400 });
            }
        }

        let result;
        if (smsResult) {
            result = smsResult;
            callListSkipped = guardSkipped?.call_list ?? 0;
        } else if (channel === 'email') {
            result = await sendBulkEmail(
                locationKey,
                selectedContacts.map(c => ({
                    ...c,
                    email: c.email || '',
                    lastService: c.lastTreatmentType, // {{lastService}} personalization
                })),
                message,
                LOCATION_NAMES[locationKey] || 'Chin Up!',
                subject || 'Chin Up! Aesthetics',
            );
        } else {
            throw new Error('unreachable: SMS is sent by the server-checked path above');
        }

        console.log(`[ghl-reactivation] Result: sent=${result.sent}, failed=${result.failed}, skipped=${result.skipped}`);
        if (result.results?.some((r: { success: boolean; error?: string }) => !r.success)) {
            const errors = result.results.filter((r: { success: boolean; error?: string }) => !r.success).map((r: { contactId: string; error?: string }) => `${r.contactId}: ${r.error}`);
            console.warn(`[ghl-reactivation] Failed messages:`, errors.slice(0, 5));
        }

        // ── Record Campaign History (HIPAA-safe) ──
        // SMS rows were written as each text went out; here we only close the run.
        // Email still records after the loop.
        try {
            let runId: string | null = smsRunId;
            if (smsRunId) {
                await sql`
                    UPDATE campaign_runs SET total_sent = ${result.sent}, total_failed = ${result.failed}, total_skipped = ${result.skipped}
                    WHERE run_id = ${smsRunId}
                `;
            } else {
                const segmentLabel = segment ? (SMS_TEMPLATES[segment]?.label || segment) : 'unknown';
                const runResult = await sql`
                    INSERT INTO campaign_runs (segment, segment_label, channel, location_key, total_targeted, total_sent, total_failed, total_skipped, message_template_key, run_by)
                    VALUES (${segment || 'unknown'}, ${segmentLabel}, ${channel}, ${locationKey}, ${selectedContacts.length}, ${result.sent}, ${result.failed}, ${result.skipped}, ${segment || 'custom'}, ${session.user.email})
                    RETURNING run_id
                `;
                runId = runResult.rows[0]?.run_id ?? null;
                if (runId && result.results) {
                    // Insert contact records with phone/email hashes (no PII)
                    for (const r of result.results) {
                        const contact = selectedContacts.find(c => c.contactId === r.contactId);
                        const ph = contact?.phone ? hashPhone(contact.phone) : null;
                        const eh = contact?.email ? hashEmail(contact.email) : null;
                        await sql`
                            INSERT INTO campaign_contacts (run_id, contact_id, phone_hash, email_hash, location_key, channel, status, error_message, holdout, treatment, cadence_days, variant_id)
                            VALUES (${runId}, ${r.contactId}, ${ph}, ${eh}, ${locationKey}, ${channel}, ${r.success ? 'sent' : 'failed'}, ${r.error?.slice(0, 200) || null}, false, ${contact?.lastTreatmentType || null}, ${contact?.daysSinceOutreach ?? null}, ${variantId || null})
                        `;
                    }
                }
            }

            if (runId) {
                // Record the ~12% holdout control group (not messaged) for lift measurement.
                // Log each control patient ONCE — they are a stable, deterministic group
                // that is never messaged, so without this guard they were re-inserted on
                // every daily cron run, inflating the holdout row count ~10x and poisoning
                // the messaged-vs-holdout lift comparison.
                if (segment === 'maintenance') {
                    try {
                        const due = await getMaintenanceDuePatients(locationKey);
                        const loggedRows = (await sql`
                            SELECT DISTINCT cc.contact_id
                            FROM campaign_contacts cc
                            JOIN campaign_runs r ON r.run_id = cc.run_id
                            WHERE cc.holdout = true AND r.segment = 'maintenance'
                        `).rows as Array<{ contact_id: string }>;
                        const alreadyLogged = new Set(loggedRows.map(row => row.contact_id));
                        const controls = due.filter(p =>
                            p.holdout && p.ghlContactId && p.phone && !alreadyLogged.has(p.ghlContactId));
                        for (const p of controls) {
                            await sql`
                                INSERT INTO campaign_contacts (run_id, contact_id, phone_hash, location_key, channel, status, holdout, treatment, cadence_days, variant_id)
                                VALUES (${runId}, ${p.ghlContactId!}, ${hashPhone(p.phone)}, ${locationKey}, ${channel}, 'holdout', true, ${p.treatmentDisplay}, ${p.daysSince}, ${variantId || null})
                            `;
                        }
                    } catch (e) {
                        console.warn('[ghl-reactivation] Holdout logging failed:', e);
                    }
                }
            }
        } catch (err) {
            console.warn('[ghl-reactivation] Campaign history recording failed:', err);
            // Non-blocking — campaign was still sent
        }

        return NextResponse.json({
            ...result,
            channel,
            emailCapped,
            emailCapRemaining: emailCapped ? contactIds.length - MAX_EMAIL_PER_RUN : 0,
            callListSkipped,
            ...(guardSkipped ? { guardSkipped } : {}),
            message: `Campaign complete: ${result.sent} sent, ${result.failed} failed, ${result.skipped} skipped`
                + (callListSkipped ? `, ${callListSkipped} left out (on the lapsed-patient call list)` : ''),
            sentBy: session.user.email,
            sentAt: new Date().toISOString(),
        });
    } catch (error: unknown) {
        console.error('[ghl-reactivation] POST Error:', error);
        const message = error instanceof Error ? error.message : 'Failed to send campaign';
        return NextResponse.json({ error: message }, { status: 500 });
    }
}
