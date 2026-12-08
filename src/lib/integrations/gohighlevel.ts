/**
 * GoHighLevel API Client — Strategic Pipeline Analytics
 * Uses the v2 API with Private Integration Tokens (v1 rest.gohighlevel.com went down 2026-12-08).
 * Fetches pipeline data, opportunities, contacts, and conversations
 * across 3 Chin Up! Aesthetics locations (Decatur, Smyrna/Vinings, Kennesaw).
 *
 * Base URL: https://services.leadconnectorhq.com
 * Auth: Private Integration Token per location — Bearer token + Version header
 * Rate Limits: 100 req/10s burst, 200K/day
 *
 * Real Data Structure (discovered 2026-03-04):
 *   Decatur: 6 pipelines (Leads, Offers, 4 ad-specific), 5925 opps, 19849 contacts
 *   Smyrna/Vinings: 1 pipeline (Leads), 1593 opps, 4439 contacts
 *   Kennesaw: 1 pipeline (Leads), 2435 opps, 7493 contacts
 *   Source values: "fb-lead-form", "Website", "Facebook", etc.
 */

import { trackCall } from '@/lib/api-usage-tracker';
import { pgCacheGet, pgCacheSet } from '@/lib/pg-cache';
import { mapLimit } from '@/lib/concurrency';

const GHL_BASE = 'https://services.leadconnectorhq.com';
const GHL_API_VERSION = '2021-07-28';

// --- Types ---

export type LocationKey = 'decatur' | 'smyrna' | 'kennesaw';

export interface GHLLocation {
    key: LocationKey;
    name: string;
    locationId: string;
    apiKey: string;
}

export interface GHLPipeline {
    id: string;
    name: string;
    stages: GHLStage[];
    locationKey: LocationKey;
}

export interface GHLStage {
    id: string;
    name: string;
    position: number;
}

export interface GHLOpportunity {
    id: string;
    name: string;
    monetaryValue: number;
    pipelineId: string;
    pipelineStageId: string;
    status: string; // open, won, lost, abandoned
    source: string;
    contactId: string;
    contactName: string;
    contactEmail: string;
    contactPhone: string;
    contactTags: string[];
    contactDateUpdated?: string; // from nested contact object — reflects last contact activity
    contactDND?: boolean; // native GHL DND status
    assignedTo: string | null;
    createdAt: string;
    updatedAt: string;
    lastStatusChangeAt: string;
    stageName?: string;
    locationKey: LocationKey;
}

export interface GHLContact {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    source: string;
    tags: string[];
    dateAdded: string;
    dateUpdated: string;
    city?: string;
    state?: string;
}

export interface PipelineSummary {
    location: LocationKey;
    locationName: string;
    pipelines: {
        id: string;
        name: string;
        stages: {
            id: string;
            name: string;
            position: number;
            count: number;
            value: number;
            opportunities: GHLOpportunity[];
        }[];
        totalOpen: number;
        totalValue: number;
        wonCount: number;
        wonValue: number;
        lostCount: number;
    }[];
}

export interface FullPipelineData {
    locations: PipelineSummary[];
    totals: {
        totalOpen: number;
        totalValue: number;
        totalWon: number;
        totalWonValue: number;
        totalLost: number;
        conversionRate: number;
    };
    sourceBreakdown: { source: string; count: number; value: number }[];
    fetchedAt: string;
}

// --- Config ---

export function getLocations(): GHLLocation[] {
    const locations: GHLLocation[] = [];
    const configs: { key: LocationKey; name: string; envId: string; envKey: string }[] = [
        { key: 'decatur', name: 'Decatur', envId: 'GHL_LOCATION_ID_DECATUR', envKey: 'GHL_PIT_DECATUR' },
        { key: 'smyrna', name: 'Smyrna/Vinings', envId: 'GHL_LOCATION_ID_SMYRNA', envKey: 'GHL_PIT_SMYRNA' },
        { key: 'kennesaw', name: 'Kennesaw', envId: 'GHL_LOCATION_ID_KENNESAW', envKey: 'GHL_PIT_KENNESAW' },
    ];
    for (const c of configs) {
        const locationId = process.env[c.envId];
        const apiKey = process.env[c.envKey];
        if (locationId && apiKey) {
            locations.push({ key: c.key, name: c.name, locationId, apiKey });
        }
    }
    return locations;
}

export function isGHLConfigured(): boolean {
    return getLocations().length > 0;
}

// --- Generic Fetcher ---

async function ghlFetch<T>(apiKey: string, endpoint: string, params?: Record<string, string>): Promise<T> {
    let url = `${GHL_BASE}${endpoint}`;
    if (params) {
        const search = new URLSearchParams(params);
        url += (url.includes('?') ? '&' : '?') + search.toString();
    }

    for (let attempt = 0; ; attempt++) {
        const res = await fetch(url, {
            headers: { 'Authorization': `Bearer ${apiKey}`, 'Version': GHL_API_VERSION },
        });

        if (res.ok) return res.json();

        // Back off on 429 (1s, 2s, 4s) now that calls run in parallel
        if (res.status === 429 && attempt < 3) {
            await new Promise(r => setTimeout(r, 1000 * 2 ** attempt));
            continue;
        }

        const text = await res.text();
        throw new Error(`GHL API error (${res.status}): ${text}`);
    }
}

// --- Core API Methods ---

export async function getPipelines(location: GHLLocation): Promise<GHLPipeline[]> {
    const data = await ghlFetch<{ pipelines: { id: string; name: string; stages?: { id: string; name: string }[] }[] }>(location.apiKey, '/opportunities/pipelines', { locationId: location.locationId });
    trackCall('ghl', 'getPipelines', false);

    return (data.pipelines || []).map((p, idx: number) => ({
        id: p.id,
        name: p.name,
        stages: (p.stages || []).map((s, sIdx: number) => ({
            id: s.id,
            name: s.name,
            position: sIdx,
        })),
        locationKey: location.key,
    }));
}

interface RawGHLOpportunity {
    id: string;
    name?: string;
    monetaryValue?: number;
    pipelineId: string;
    pipelineStageId: string;
    status?: string;
    source?: string;
    contact?: {
        id?: string;
        name?: string;
        email?: string;
        phone?: string;
        tags?: string[];
        dateUpdated?: string;
        dnd?: boolean;
        dndSettings?: { Call?: { status?: string }; SMS?: { status?: string } };
    };
    assignedTo?: string | null;
    createdAt: string;
    updatedAt: string;
    lastStatusChangeAt?: string;
}

function parseOpportunity(o: RawGHLOpportunity, locationKey: LocationKey): GHLOpportunity {
    return {
        id: o.id,
        name: o.name || 'Unknown',
        monetaryValue: o.monetaryValue || 0,
        pipelineId: o.pipelineId,
        pipelineStageId: o.pipelineStageId,
        status: o.status || 'open',
        source: o.source || '',
        contactId: o.contact?.id || '',
        contactName: o.contact?.name || o.name || '',
        contactEmail: o.contact?.email || '',
        contactPhone: o.contact?.phone || '',
        contactTags: o.contact?.tags || [],
        contactDateUpdated: o.contact?.dateUpdated || undefined,
        contactDND: o.contact?.dnd === true || o.contact?.dndSettings?.Call?.status === 'active' || o.contact?.dndSettings?.SMS?.status === 'active' || false,
        assignedTo: o.assignedTo || null,
        createdAt: o.createdAt,
        updatedAt: o.updatedAt,
        lastStatusChangeAt: o.lastStatusChangeAt || o.updatedAt,
        locationKey,
    };
}

interface OpportunityMeta {
    total?: number;
    startAfter?: number;
    startAfterId?: string;
    nextPage?: number | null;
}

export async function getOpportunities(
    location: GHLLocation,
    pipelineId: string,
    options?: { status?: string; maxPages?: number },
): Promise<{ opportunities: GHLOpportunity[]; total: number }> {
    const allOpps: GHLOpportunity[] = [];
    const seen = new Set<string>();
    let startAfter: number | undefined;
    let startAfterId: string | undefined;
    let total = 0;
    const maxPages = options?.maxPages || 50;

    for (let page = 0; page < maxPages; page++) {
        const params: Record<string, string> = { location_id: location.locationId, pipeline_id: pipelineId, limit: '100' };
        if (options?.status) params.status = options.status;
        if (startAfter !== undefined) params.startAfter = startAfter.toString();
        if (startAfterId) params.startAfterId = startAfterId;

        const data = await ghlFetch<{ opportunities: RawGHLOpportunity[]; meta?: OpportunityMeta }>(
            location.apiKey,
            '/opportunities/search',
            params
        );
        trackCall('ghl', 'getOpportunities', false);

        total = data.meta?.total || total;
        const opps = (data.opportunities || []).map(o => parseOpportunity(o, location.key));
        // GHL repeats a row across page boundaries; count each opportunity once.
        for (const o of opps) {
            if (seen.has(o.id)) continue;
            seen.add(o.id);
            allOpps.push(o);
        }

        // Stop if no more pages
        if (!data.meta?.nextPage || opps.length < 100) break;
        startAfter = data.meta.startAfter;
        startAfterId = data.meta.startAfterId;
    }

    return { opportunities: allOpps, total };
}

/** Get just the count for a status without fetching all records */
export async function getOpportunityCount(
    location: GHLLocation,
    pipelineId: string,
    status: string,
): Promise<number> {
    const data = await ghlFetch<{ meta?: { total?: number } }>(
        location.apiKey,
        '/opportunities/search',
        { location_id: location.locationId, pipeline_id: pipelineId, limit: '1', status }
    );
    trackCall('ghl', 'getOpportunityCount', false);
    return data.meta?.total || 0;
}

export async function getContacts(
    location: GHLLocation,
    limit = 100,
    startAfter?: number,
): Promise<{ contacts: GHLContact[]; total: number }> {
    const params: Record<string, string> = { locationId: location.locationId, limit: limit.toString() };
    if (startAfter) params.startAfter = startAfter.toString();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = await ghlFetch<{ contacts: any[]; meta?: { total?: number } }>(
        location.apiKey,
        '/contacts/',
        params
    );
    trackCall('ghl', 'getContacts', false);

    const contacts: GHLContact[] = (data.contacts || []).map((c: any) => ({
        id: c.id,
        firstName: c.firstName || '',
        lastName: c.lastName || '',
        email: c.email || '',
        phone: c.phone || '',
        source: c.source || '',
        tags: c.tags || [],
        dateAdded: c.dateAdded,
        dateUpdated: c.dateUpdated,
        city: c.city,
        state: c.state,
    }));

    return { contacts, total: data.meta?.total || contacts.length };
}

export async function getContact(location: GHLLocation, contactId: string): Promise<GHLContact | null> {
    try {
        const data = await ghlFetch<{ contact: any }>(
            location.apiKey,
            `/contacts/${contactId}`
        );
        trackCall('ghl', 'getContact', false);

        const c = data.contact;
        if (!c) return null;

        return {
            id: c.id,
            firstName: c.firstName || '',
            lastName: c.lastName || '',
            email: c.email || '',
            phone: c.phone || '',
            source: c.source || '',
            tags: c.tags || [],
            dateAdded: c.dateAdded,
            dateUpdated: c.dateUpdated,
            city: c.city,
            state: c.state,
        };
    } catch {
        return null;
    }
}

// --- Cache ---

interface PipelineSnapshot {
    locations: PipelineSummary[];
    openOpps: GHLOpportunity[];
    fetchedAt: string;
}

// Shared across serverless instances via Postgres (a per-instance variable missed
// on most Vercel requests). 15 minutes, same as before.
const PIPELINE_CACHE_KEY = 'ghl_pipeline_snapshot_v1';
const PIPELINE_CACHE_TTL_HOURS = 0.25;
// Concurrent cold callers (e.g. getStaleLeads + getFullPipelineData in one
// request) share a single fetch instead of each pulling every pipeline.
let pipelineInflight: Promise<PipelineSnapshot> | null = null;

// --- Master Aggregator ---

export async function getFullPipelineData(options?: {
    locationFilter?: LocationKey;
    forceRefresh?: boolean;
}): Promise<FullPipelineData> {
    if (!options?.forceRefresh) {
        const cached = await pgCacheGet<PipelineSnapshot>(PIPELINE_CACHE_KEY);
        if (cached) {
            trackCall('ghl', 'getFullPipelineData', true);
            return summarizePipeline(cached, options?.locationFilter);
        }
    }

    if (!pipelineInflight || options?.forceRefresh) {
        const p = fetchPipelineSnapshot().finally(() => {
            if (pipelineInflight === p) pipelineInflight = null;
        });
        pipelineInflight = p;
    }
    const snapshot = await pipelineInflight;
    return summarizePipeline(snapshot, options?.locationFilter);
}

async function fetchPipelineSnapshot(): Promise<PipelineSnapshot> {
    const locations = getLocations();
    if (locations.length === 0) {
        throw new Error('No GHL locations configured');
    }

    // Each location has its own API key (and rate limit), so fetch them together.
    const perLocation = await Promise.all(locations.map(fetchLocationPipelines));

    const snapshot: PipelineSnapshot = {
        locations: perLocation.map(l => l.summary),
        openOpps: perLocation.flatMap(l => l.openOpps),
        fetchedAt: new Date().toISOString(),
    };
    await pgCacheSet(PIPELINE_CACHE_KEY, snapshot, { ttlHours: PIPELINE_CACHE_TTL_HOURS });
    return snapshot;
}

async function fetchLocationPipelines(loc: GHLLocation): Promise<{ summary: PipelineSummary; openOpps: GHLOpportunity[] }> {
    try {
        const pipelines = await getPipelines(loc);

        // Up to 3 pipelines at once (4 requests each) keeps a location under
        // GHL's 100 req/10s. Results keep pipeline order.
        const perPipeline = await mapLimit(pipelines, 3, async (pipeline) => {
            // Fetch open opportunities (full details for pipeline analysis)
            // and just counts for won/lost/abandoned (saves API calls)
            const [openResult, wonCount, lostCount, abandonedCount] = await Promise.all([
                getOpportunities(loc, pipeline.id, { status: 'open', maxPages: 30 }),
                getOpportunityCount(loc, pipeline.id, 'won'),
                getOpportunityCount(loc, pipeline.id, 'lost'),
                getOpportunityCount(loc, pipeline.id, 'abandoned'),
            ]);

            const openOpps = openResult.opportunities;

            // Group open opps by stage
            const stageMap = new Map<string, {
                count: number;
                value: number;
                opportunities: GHLOpportunity[];
            }>();

            for (const stage of pipeline.stages) {
                stageMap.set(stage.id, { count: 0, value: 0, opportunities: [] });
            }

            let totalOpen = 0, totalValue = 0;

            for (const opp of openOpps) {
                const stage = pipeline.stages.find(s => s.id === opp.pipelineStageId);
                opp.stageName = stage?.name || 'Unknown';

                totalOpen++;
                totalValue += opp.monetaryValue;

                const stageData = stageMap.get(opp.pipelineStageId);
                if (stageData) {
                    stageData.count++;
                    stageData.value += opp.monetaryValue;
                    stageData.opportunities.push(opp);
                }
            }

            return {
                openOpps,
                entry: {
                    id: pipeline.id,
                    name: pipeline.name,
                    stages: pipeline.stages.map(s => {
                        const d = stageMap.get(s.id) || { count: 0, value: 0, opportunities: [] };
                        return { ...s, ...d };
                    }),
                    totalOpen,
                    totalValue,
                    wonCount,
                    wonValue: 0, // would need full fetch of won opps to compute — keep lean
                    lostCount: lostCount + abandonedCount,
                },
            };
        });

        return {
            summary: {
                location: loc.key,
                locationName: loc.name,
                pipelines: perPipeline.map(p => p.entry),
            },
            openOpps: perPipeline.flatMap(p => p.openOpps),
        };
    } catch (error) {
        // A missing location would silently shrink every total for 15 minutes.
        console.error(`[GHL] Failed to fetch data for ${loc.name}:`, error);
        throw error;
    }
}

/** Totals and source mix for the selected location (or all of them). */
function summarizePipeline(snapshot: PipelineSnapshot, locationFilter?: LocationKey): FullPipelineData {
    const locationSummaries = locationFilter
        ? snapshot.locations.filter(l => l.location === locationFilter)
        : snapshot.locations;
    const openOpps = locationFilter
        ? snapshot.openOpps.filter(o => o.locationKey === locationFilter)
        : snapshot.openOpps;

    const sourceMap = new Map<string, { count: number; value: number }>();
    for (const opp of openOpps) {
        const src = opp.source || 'Unknown';
        const existing = sourceMap.get(src) || { count: 0, value: 0 };
        existing.count++;
        existing.value += opp.monetaryValue;
        sourceMap.set(src, existing);
    }

    // Compute totals
    let totalOpen = 0, totalValue = 0, totalWon = 0, totalWonValue = 0, totalLost = 0;
    for (const loc of locationSummaries) {
        for (const p of loc.pipelines) {
            totalOpen += p.totalOpen;
            totalValue += p.totalValue;
            totalWon += p.wonCount;
            totalWonValue += p.wonValue;
            totalLost += p.lostCount;
        }
    }

    const totalClosed = totalWon + totalLost;
    const conversionRate = totalClosed > 0 ? Math.round((totalWon / totalClosed) * 100) : 0;

    // Source breakdown sorted by count
    const sourceBreakdown = Array.from(sourceMap.entries())
        .map(([source, data]) => ({ source, ...data }))
        .sort((a, b) => b.count - a.count);

    return {
        locations: locationSummaries,
        totals: { totalOpen, totalValue, totalWon, totalWonValue, totalLost, conversionRate },
        sourceBreakdown,
        fetchedAt: snapshot.fetchedAt,
    };
}

// --- Stale Lead Analysis ---

export interface StaleLead {
    opportunity: GHLOpportunity;
    daysSinceActivity: number;
    staleness: 'at-risk' | 'stale' | 'dormant';
    lastActivitySource: 'opportunity' | 'contact' | 'conversation'; // which timestamp determined staleness
    locationKey: LocationKey;
    locationName: string;
    pipelineName: string;
    stageName: string;
    // Conversation enrichment fields (populated when enrichWithConversations is true)
    lastCommunicationDate?: string;
    daysSinceCommunication?: number;
    engagementSummary?: {
        totalMessages: number;
        totalConversations: number;
        lifecycleStage: string;
        lastInbound: string | null;
        lastOutbound: string | null;
    };
    falsePositive?: boolean; // true if conversations show recent activity despite stale timestamp
}

// Separate cache for contact dateUpdated values (avoids re-fetching on every call)
const contactDateCache = new Map<string, { dateUpdated: string | null; timestamp: number }>();
// Contact dates are shared across instances so a cold start doesn't re-fetch thousands.
const CONTACT_DATES_PG_KEY = 'ghl_contact_dates_v1';
const CONTACT_DATES_PG_TTL_HOURS = 6;
// Leaves room in the 300s function limit for the rest of the request. Contacts not
// reached keep their opportunity date; the next load picks up where this one stopped.
const CONTACT_FETCH_BUDGET_MS = 60 * 1000;

/** Batch-fetch with concurrency limit */
async function batchAsync<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
    for (let i = 0; i < items.length; i += concurrency) {
        await Promise.all(items.slice(i, i + concurrency).map(fn));
    }
}

export async function getStaleLeads(locationFilter?: LocationKey): Promise<StaleLead[]> {
    const pipelineData = await getFullPipelineData({ locationFilter });
    const now = Date.now();
    const MS_PER_DAY = 1000 * 60 * 60 * 24;

    // Build location lookup for contact fetching
    const locationsByKey = new Map<LocationKey, GHLLocation>();
    for (const loc of getLocations()) locationsByKey.set(loc.key, loc);

    // Helper: get most recent timestamp from multiple date strings
    function mostRecentMs(...dates: (string | undefined | null)[]): number {
        let max = 0;
        for (const d of dates) {
            if (d) {
                const ms = new Date(d).getTime();
                if (ms > max) max = ms;
            }
        }
        return max;
    }

    // First pass: find opportunities that look stale by opp data alone
    interface CandidateLead {
        opp: GHLOpportunity;
        oppDaysSince: number;
        contactDaysSince: number | null;
        locationKey: LocationKey;
        locationName: string;
        pipelineName: string;
        stageName: string;
    }
    const candidates: CandidateLead[] = [];
    let hasAnyContactDate = false;

    for (const locSummary of pipelineData.locations) {
        for (const pipeline of locSummary.pipelines) {
            for (const stage of pipeline.stages) {
                for (const opp of stage.opportunities) {
                    // Use the MOST RECENT of all opp timestamps (not fallback chain)
                    const oppMs = mostRecentMs(opp.lastStatusChangeAt, opp.updatedAt, opp.createdAt);
                    if (!oppMs) continue;

                    const oppDaysSince = Math.floor((now - oppMs) / MS_PER_DAY);
                    if (oppDaysSince < 14) continue; // Not stale by any measure

                    // Check if contactDateUpdated came from the opportunity response (Layer 1)
                    let contactDaysSince: number | null = null;
                    if (opp.contactDateUpdated) {
                        hasAnyContactDate = true;
                        contactDaysSince = Math.floor((now - new Date(opp.contactDateUpdated).getTime()) / MS_PER_DAY);
                    }

                    candidates.push({
                        opp, oppDaysSince, contactDaysSince,
                        locationKey: locSummary.location,
                        locationName: locSummary.locationName,
                        pipelineName: pipeline.name,
                        stageName: stage.name,
                    });
                }
            }
        }
    }

    // Layer 2 fallback: fetch contact dateUpdated for stale candidates
    // Only fires if contactDateUpdated wasn't in the opportunity response
    if (!hasAnyContactDate && candidates.length > 0) {
        const persisted = await pgCacheGet<Record<string, { dateUpdated: string | null; timestamp: number }>>(CONTACT_DATES_PG_KEY) || {};
        // Filter to candidates we haven't cached yet
        const needsFetch = candidates.filter(c => {
            if (!c.opp.contactId) return false;
            const cached = contactDateCache.get(c.opp.contactId) || persisted[c.opp.contactId];
            if (cached && (now - cached.timestamp) < CONTACT_DATES_PG_TTL_HOURS * 3600 * 1000) {
                // Use cached value
                if (cached.dateUpdated) {
                    c.contactDaysSince = Math.floor((now - new Date(cached.dateUpdated).getTime()) / MS_PER_DAY);
                }
                return false;
            }
            return true;
        });

        if (needsFetch.length > 0) {
            console.log(`[ghl-stale] Fetching ${needsFetch.length} contacts for dateUpdated (${candidates.length - needsFetch.length} cached)`);
            const deadline = Date.now() + CONTACT_FETCH_BUDGET_MS;
            const fetched: typeof persisted = {};
            await batchAsync(needsFetch, 20, async (c) => {
                if (Date.now() > deadline) return;
                const location = locationsByKey.get(c.opp.locationKey);
                if (!location) return;
                const contact = await getContact(location, c.opp.contactId);
                if (!contact) return; // failed lookup: retry next load rather than cache a miss
                const dateUpdated = contact.dateUpdated || null;
                const entry = { dateUpdated, timestamp: now };
                contactDateCache.set(c.opp.contactId, entry);
                fetched[c.opp.contactId] = entry;
                if (dateUpdated) {
                    c.contactDaysSince = Math.floor((now - new Date(dateUpdated).getTime()) / MS_PER_DAY);
                }
            });
            if (Object.keys(fetched).length > 0) {
                const fresh = Object.fromEntries(Object.entries(persisted)
                    .filter(([, v]) => (now - v.timestamp) < CONTACT_DATES_PG_TTL_HOURS * 3600 * 1000));
                await pgCacheSet(CONTACT_DATES_PG_KEY, { ...fresh, ...fetched }, { ttlHours: CONTACT_DATES_PG_TTL_HOURS });
            }
        }
    }

    // Final classification using the most recent activity (opp or contact)
    const staleLeads: StaleLead[] = [];
    for (const c of candidates) {
        const daysSince = c.contactDaysSince !== null
            ? Math.min(c.oppDaysSince, c.contactDaysSince)
            : c.oppDaysSince;
        const activitySource: 'opportunity' | 'contact' =
            (c.contactDaysSince !== null && c.contactDaysSince < c.oppDaysSince) ? 'contact' : 'opportunity';

        let staleness: 'at-risk' | 'stale' | 'dormant' | null = null;
        if (daysSince >= 60) staleness = 'dormant';
        else if (daysSince >= 30) staleness = 'stale';
        else if (daysSince >= 14) staleness = 'at-risk';

        if (staleness) {
            staleLeads.push({
                opportunity: c.opp,
                daysSinceActivity: daysSince,
                staleness,
                lastActivitySource: activitySource,
                locationKey: c.locationKey,
                locationName: c.locationName,
                pipelineName: c.pipelineName,
                stageName: c.stageName,
            });
        }
    }

    staleLeads.sort((a, b) => b.daysSinceActivity - a.daysSinceActivity);
    return staleLeads;
}
