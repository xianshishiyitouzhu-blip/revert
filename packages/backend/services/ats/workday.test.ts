import { jest, describe, expect, it, beforeEach } from '@jest/globals';
import axios from 'axios';
import { TP_ID } from '@prisma/client';
import {
    parseWorkdayOrgUrl,
    resolveWorkdayUrls,
    clampWorkdayLimit,
    extractWorkdayList,
    computeNextCursor,
    workdayRequest,
} from './workday';
import { atsFields } from '../../prisma/fields';
import { AtsStandardObjects } from '../../constants/common';
import { preprocessUnifyObject } from '../../helpers/crm/transform/preprocess';

jest.mock('axios');
const mockedAxios = axios as unknown as jest.MockedFunction<typeof axios>;

const ORG_URL = 'https://impl-services1.wd10.myworkday.com/ccx/api/v1/acme';

describe('parseWorkdayOrgUrl', () => {
    it('derives per-tenant URLs from the REST endpoint base', () => {
        const urls = parseWorkdayOrgUrl(ORG_URL);
        expect(urls.origin).toBe('https://impl-services1.wd10.myworkday.com');
        expect(urls.tenant).toBe('acme');
        expect(urls.restV1Base).toBe('https://impl-services1.wd10.myworkday.com/ccx/api/v1/acme');
        expect(urls.recruitingBase).toBe('https://impl-services1.wd10.myworkday.com/ccx/api/recruiting/v4/acme');
        expect(urls.tokenUrl).toBe('https://impl-services1.wd10.myworkday.com/ccx/oauth2/acme/token');
        expect(urls.authorizeUrl).toBe('https://impl-services1.wd10.myworkday.com/ccx/oauth2/acme/authorize');
        expect(urls.apiBase).toBe('https://impl-services1.wd10.myworkday.com/ccx/api');
    });

    it('accepts a trailing slash', () => {
        expect(parseWorkdayOrgUrl(ORG_URL + '/').tenant).toBe('acme');
    });

    it('rejects non-URL input', () => {
        expect(() => parseWorkdayOrgUrl('not-a-url')).toThrow(/Invalid Workday org_url/);
    });

    it('rejects URLs that are not a tenant REST v1 endpoint', () => {
        expect(() => parseWorkdayOrgUrl('https://example.com/ccx/api/v2/acme')).toThrow(/Invalid Workday org_url/);
        expect(() => parseWorkdayOrgUrl('https://example.com/some/other/path')).toThrow(/Invalid Workday org_url/);
        expect(() => parseWorkdayOrgUrl('https://example.com/ccx/api/v1/')).toThrow(/Invalid Workday org_url/);
    });
});

describe('resolveWorkdayUrls', () => {
    it('prefers the per-connection tp_account_url', () => {
        const urls = resolveWorkdayUrls({
            tp_account_url: ORG_URL,
            app: { app_config: { org_url: 'https://other.example.com/ccx/api/v1/other' } },
        });
        expect(urls.tenant).toBe('acme');
    });

    it('falls back to the app org_url config', () => {
        const urls = resolveWorkdayUrls({
            tp_account_url: null,
            app: { app_config: { org_url: ORG_URL } },
        });
        expect(urls.tenant).toBe('acme');
    });

    it('throws a clear error when no org_url is configured', () => {
        expect(() => resolveWorkdayUrls({ tp_account_url: null, app: null })).toThrow(/org_url is not configured/);
        expect(() => resolveWorkdayUrls({})).toThrow(/org_url is not configured/);
    });
});

describe('clampWorkdayLimit', () => {
    it('defaults to 20', () => {
        expect(clampWorkdayLimit(undefined)).toBe(20);
        expect(clampWorkdayLimit(0)).toBe(20);
        expect(clampWorkdayLimit(NaN)).toBe(20);
    });

    it('passes through in-range values and caps at 100', () => {
        expect(clampWorkdayLimit(5)).toBe(5);
        expect(clampWorkdayLimit(100)).toBe(100);
        expect(clampWorkdayLimit(250)).toBe(100);
    });
});

describe('extractWorkdayList', () => {
    it('reads the {total, data} envelope', () => {
        expect(extractWorkdayList({ total: 2, data: [{ id: 1 }, { id: 2 }] })).toEqual({
            items: [{ id: 1 }, { id: 2 }],
            total: 2,
        });
    });

    it('accepts a bare array', () => {
        expect(extractWorkdayList([{ id: 1 }])).toEqual({ items: [{ id: 1 }], total: 1 });
    });

    it('handles missing total and unexpected shapes', () => {
        expect(extractWorkdayList({ data: [{ id: 1 }] })).toEqual({
            items: [{ id: 1 }],
            total: undefined,
        });
        expect(extractWorkdayList(null)).toEqual({ items: [], total: undefined });
        expect(extractWorkdayList({})).toEqual({ items: [], total: undefined });
    });
});

describe('computeNextCursor', () => {
    it('advances while more results remain', () => {
        expect(computeNextCursor({ offset: 0, limit: 20, count: 20, total: 45 })).toBe('20');
        expect(computeNextCursor({ offset: 20, limit: 20, count: 20, total: 45 })).toBe('40');
    });

    it('ends on the last page', () => {
        expect(computeNextCursor({ offset: 40, limit: 20, count: 5, total: 45 })).toBeUndefined();
        expect(computeNextCursor({ offset: 0, limit: 20, count: 20, total: 20 })).toBeUndefined();
    });

    it('ends on an empty page', () => {
        expect(computeNextCursor({ offset: 0, limit: 20, count: 0, total: 0 })).toBeUndefined();
        expect(computeNextCursor({ offset: 40, limit: 20, count: 0, total: 45 })).toBeUndefined();
    });

    it('survives the total: 0 quirk on a full page', () => {
        // Some Workday list responses report total: 0 on non-empty pages; a
        // full page must still advance instead of silently truncating.
        expect(computeNextCursor({ offset: 0, limit: 20, count: 20, total: 0 })).toBe('20');
        expect(computeNextCursor({ offset: 0, limit: 20, count: 7, total: 0 })).toBeUndefined();
    });

    it('advances on a full page when total is missing', () => {
        expect(computeNextCursor({ offset: 0, limit: 20, count: 20 })).toBe('20');
        expect(computeNextCursor({ offset: 0, limit: 20, count: 3 })).toBeUndefined();
    });
});

describe('workdayRequest', () => {
    beforeEach(() => {
        mockedAxios.mockReset();
    });

    it('sends the bearer token and returns response data', async () => {
        mockedAxios.mockResolvedValue({ data: { total: 0, data: [] } } as any);
        const data = await workdayRequest({
            method: 'get',
            url: `${ORG_URL}/jobPostings`,
            token: 'token-123',
            params: { limit: 20, offset: 0 },
        });
        expect(data).toEqual({ total: 0, data: [] });
        expect(mockedAxios).toHaveBeenCalledWith(
            expect.objectContaining({
                method: 'get',
                url: `${ORG_URL}/jobPostings`,
                headers: expect.objectContaining({ Authorization: 'Bearer token-123' }),
                params: { limit: 20, offset: 0 },
            }),
        );
    });

    it('JSON-encodes POST bodies with a JSON content type', async () => {
        mockedAxios.mockResolvedValue({ data: { id: 'p1' } } as any);
        await workdayRequest({
            method: 'post',
            url: 'https://impl-services1.wd10.myworkday.com/ccx/api/recruiting/v4/acme/prospects',
            token: 'token-123',
            data: { candidate: { name: { firstName: 'Ada' } } },
        });
        expect(mockedAxios).toHaveBeenCalledWith(
            expect.objectContaining({
                headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
                data: JSON.stringify({ candidate: { name: { firstName: 'Ada' } } }),
            }),
        );
    });

    it('propagates HTTP errors to the caller', async () => {
        mockedAxios.mockRejectedValue(new Error('Request failed with status code 401'));
        await expect(workdayRequest({ method: 'get', url: `${ORG_URL}/workers`, token: 'bad' })).rejects.toThrow('401');
    });
});

describe('Workday field mappings (prisma/fields atsFields)', () => {
    it('has an explicit workday entry for every ATS field', () => {
        for (const objType of Object.values(AtsStandardObjects)) {
            for (const field of atsFields[objType] as any[]) {
                expect(field.source_field_name).toHaveProperty(TP_ID.workday);
            }
        }
    });

    it('maps the documented Workday prospect fields for candidates', () => {
        const byTarget = Object.fromEntries(
            (atsFields[AtsStandardObjects.candidate] as any[]).map((f) => [f.target_field_name, f]),
        );
        expect(byTarget['id'].source_field_name[TP_ID.workday]).toBe('id');
        expect(byTarget['first_name'].source_field_name[TP_ID.workday]).toBe('candidate.name.firstName');
        expect(byTarget['last_name'].source_field_name[TP_ID.workday]).toBe('candidate.name.lastName');
        expect(byTarget['email_addresses'].source_field_name[TP_ID.workday]).toBe('email_addresses');
    });

    it('maps the documented Workday jobPosting fields for jobs', () => {
        const byTarget = Object.fromEntries(
            (atsFields[AtsStandardObjects.job] as any[]).map((f) => [f.target_field_name, f]),
        );
        expect(byTarget['id'].source_field_name[TP_ID.workday]).toBe('id');
        expect(byTarget['name'].source_field_name[TP_ID.workday]).toBe('title');
        expect(byTarget['notes'].source_field_name[TP_ID.workday]).toBe('jobDescription');
        expect(byTarget['opened_at'].source_field_name[TP_ID.workday]).toBe('startDate');
        expect(byTarget['closed_at'].source_field_name[TP_ID.workday]).toBe('endDate');
    });

    it('maps organization id/descriptor for departments', () => {
        const byTarget = Object.fromEntries(
            (atsFields[AtsStandardObjects.department] as any[]).map((f) => [f.target_field_name, f]),
        );
        expect(byTarget['id'].source_field_name[TP_ID.workday]).toBe('id');
        expect(byTarget['name'].source_field_name[TP_ID.workday]).toBe('descriptor');
    });

    it('leaves every offer field unmapped (no Workday REST offers resource)', () => {
        for (const field of atsFields[AtsStandardObjects.offer] as any[]) {
            expect(field.source_field_name[TP_ID.workday]).toBeUndefined();
        }
    });
});

describe('Workday preprocess (unify shaping)', () => {
    it('wraps the single prospect email into email_addresses', () => {
        const out: any = preprocessUnifyObject({
            obj: { id: 'p1', candidate: { email: 'ada@example.com' } },
            tpId: 'workday' as any,
            objType: AtsStandardObjects.candidate,
        });
        expect(out.email_addresses).toEqual([{ value: 'ada@example.com', type: undefined }]);
    });

    it('produces an empty email_addresses when the prospect has no email', () => {
        const out: any = preprocessUnifyObject({
            obj: { id: 'p1', candidate: {} },
            tpId: 'workday' as any,
            objType: AtsStandardObjects.candidate,
        });
        expect(out.email_addresses).toEqual([]);
    });

    it('wraps jobPosting company/primaryLocation into departments/offices', () => {
        const out: any = preprocessUnifyObject({
            obj: {
                id: 'j1',
                company: { id: 'c1', descriptor: 'Acme Inc' },
                primaryLocation: { id: 'l1', descriptor: 'Austin' },
            },
            tpId: 'workday' as any,
            objType: AtsStandardObjects.job,
        });
        expect(out.departments).toEqual([{ id: 'c1', name: 'Acme Inc' }]);
        expect(out.offices).toEqual([{ id: 'l1', name: 'Austin' }]);
    });
});
