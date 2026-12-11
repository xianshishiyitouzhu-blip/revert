import axios from 'axios';
import { AppConfig } from '../../constants/common';

/**
 * Workday provider helpers.
 *
 * Workday is tenant-scoped: every customer tenant lives on its own host and
 * issues its own API client. There is no single global Workday API host, so
 * (unlike Lever's fixed api.lever.co) every URL is derived per connection
 * from the tenant's REST API endpoint, which Workday shows on the tenant's
 * "View API Clients" page, e.g.
 *   https://impl-services1.wd10.myworkday.com/ccx/api/v1/acme
 *
 * That endpoint base is stored as `app_config.org_url` (same pattern as MS
 * Dynamics) and copied onto the connection as `tp_account_url` at OAuth
 * time (same pattern as Zoho/SFDC/Pipedrive).
 *
 * API versions targeted (from public Workday integration docs):
 *  - Workday REST API v1:      {host}/ccx/api/v1/{tenant}/...
 *      jobPostings, organizations, workers
 *  - Workday Recruiting REST:  {host}/ccx/api/recruiting/v4/{tenant}/...
 *      prospects (candidates)
 *  - OAuth2:                   {host}/ccx/oauth2/{tenant}/authorize|token
 *
 * Workday list endpoints paginate with `limit` (1-100, default 20) and
 * `offset`, and return a `{ total, data: [...] }` envelope.
 */

export interface WorkdayUrls {
    origin: string;
    tenant: string;
    /** {origin}/ccx/api/v1/{tenant} */
    restV1Base: string;
    /** {origin}/ccx/api/recruiting/v4/{tenant} */
    recruitingBase: string;
    /** {origin}/ccx/oauth2/{tenant}/token */
    tokenUrl: string;
    /** {origin}/ccx/oauth2/{tenant}/authorize */
    authorizeUrl: string;
    /** {origin}/ccx/api — base for the generic proxy endpoint */
    apiBase: string;
}

const WORKDAY_ORG_URL_PATTERN = /^\/ccx\/api\/v1\/([^/]+)\/?$/;

/**
 * Parse a Workday tenant REST endpoint base URL (as shown in Workday's
 * "View API Clients" page) into the derived per-tenant URLs.
 * Throws a descriptive error for anything that is not a Workday tenant
 * REST v1 endpoint, so misconfiguration fails loudly instead of silently
 * calling a wrong host.
 */
export function parseWorkdayOrgUrl(orgUrl: string): WorkdayUrls {
    let parsed: URL;
    try {
        parsed = new URL(orgUrl);
    } catch {
        throw new Error(
            `Invalid Workday org_url "${orgUrl}": expected the tenant REST API endpoint shown in Workday's "View API Clients" page, e.g. https://impl-services1.wd10.myworkday.com/ccx/api/v1/{tenant}`,
        );
    }

    const match = parsed.pathname.match(WORKDAY_ORG_URL_PATTERN);
    if (!match) {
        throw new Error(
            `Invalid Workday org_url "${orgUrl}": path must look like /ccx/api/v1/{tenant} (the tenant REST API endpoint from Workday's "View API Clients" page)`,
        );
    }

    const origin = parsed.origin;
    const tenant = match[1];
    return {
        origin,
        tenant,
        restV1Base: `${origin}/ccx/api/v1/${tenant}`,
        recruitingBase: `${origin}/ccx/api/recruiting/v4/${tenant}`,
        tokenUrl: `${origin}/ccx/oauth2/${tenant}/token`,
        authorizeUrl: `${origin}/ccx/oauth2/${tenant}/authorize`,
        apiBase: `${origin}/ccx/api`,
    };
}

interface WorkdayConnectionLike {
    tp_account_url?: string | null;
    app?: {
        app_config?: unknown;
    } | null;
}

/**
 * Resolve the Workday URLs for a connection. Prefers the per-connection
 * `tp_account_url` captured at OAuth time, falling back to the app-level
 * `org_url` config. Throws if neither is set — Workday has no default
 * tenant host to fall back to.
 */
export function resolveWorkdayUrls(connection: WorkdayConnectionLike): WorkdayUrls {
    const orgUrl = connection?.tp_account_url || (connection?.app?.app_config as AppConfig | undefined)?.org_url;
    if (!orgUrl) {
        throw new Error(
            'Workday org_url is not configured for this app/connection. Set the tenant REST API endpoint (from Workday\'s "View API Clients" page) as the app\'s Organisation URL.',
        );
    }
    return parseWorkdayOrgUrl(orgUrl);
}

/** Workday caps `limit` at 100 and defaults to 20. */
export function clampWorkdayLimit(pageSize?: number): number {
    if (!pageSize || Number.isNaN(pageSize) || pageSize < 1) {
        return 20;
    }
    return Math.min(Math.floor(pageSize), 100);
}

/**
 * Normalise a Workday list response. The documented envelope is
 * `{ total, data: [...] }`; a bare array is also accepted defensively.
 */
export function extractWorkdayList(data: any): { items: any[]; total?: number } {
    if (Array.isArray(data)) {
        return { items: data, total: data.length };
    }
    if (data && Array.isArray(data.data)) {
        return {
            items: data.data,
            total: typeof data.total === 'number' ? data.total : undefined,
        };
    }
    return { items: [], total: undefined };
}

/**
 * Compute the next offset cursor for a Workday list response.
 *
 * Hardened against the `total: 0` quirk some Workday list responses exhibit
 * on non-empty pages: when `total` is missing or 0, a full page
 * (count === limit) still advances the cursor. An empty page always ends
 * pagination.
 */
export function computeNextCursor({
    offset,
    limit,
    count,
    total,
}: {
    offset: number;
    limit: number;
    count: number;
    total?: number;
}): string | undefined {
    if (count === 0) {
        return undefined;
    }
    if (total !== undefined && total > 0) {
        return offset + count < total ? String(offset + count) : undefined;
    }
    return count === limit ? String(offset + count) : undefined;
}

export async function workdayRequest({
    method,
    url,
    token,
    params,
    data,
}: {
    method: 'get' | 'post' | 'put' | 'patch' | 'delete';
    url: string;
    token: string;
    params?: Record<string, any>;
    data?: any;
}): Promise<any> {
    const result = await axios({
        method,
        url,
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        params,
        data: data !== undefined ? JSON.stringify(data) : undefined,
    });
    return result.data;
}
