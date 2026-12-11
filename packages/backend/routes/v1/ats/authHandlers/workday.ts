import axios from 'axios';
import qs from 'qs';
import config from '../../../../config';
import { logInfo } from '../../../../helpers/logger';
import { xprisma } from '../../../../prisma/client';
import { TP_ID } from '@prisma/client';
import { IntegrationAuthProps, mapIntegrationIdToIntegrationName, AppConfig } from '../../../../constants/common';
import processOAuthResult from '../../../../helpers/auth/processOAuthResult';
import sendConnectionAddedEvent from '../../../../helpers/webhooks/connection';
import BaseOAuthHandler from '../../../../helpers/auth/baseOAuthHandler';
import { parseWorkdayOrgUrl } from '../../../../services/ats/workday';

class WorkdayAuthHandler extends BaseOAuthHandler {
    async handleOAuth({
        account,
        clientId,
        clientSecret,
        code,
        integrationId,
        revertPublicKey,
        svixAppId,
        environmentId,
        tenantId,
        tenantSecretToken,
        response,
        redirectUrl,
    }: IntegrationAuthProps) {
        try {
            // Workday is tenant-scoped: the token endpoint is derived from the
            // tenant REST endpoint configured as the app's org_url (the
            // "Workday REST API Endpoint" from Workday's View API Clients page).
            const orgUrl = (account?.apps[0]?.app_config as AppConfig)?.org_url;
            if (!orgUrl) {
                throw new Error(
                    "Workday org_url is not configured for this app. Set the tenant REST API endpoint as the app's Organisation URL before connecting.",
                );
            }
            const { tokenUrl } = parseWorkdayOrgUrl(orgUrl);

            const formData = {
                grant_type: 'authorization_code',
                client_id: clientId,
                client_secret: clientSecret,
                code: code,
                redirect_uri: `${config.OAUTH_REDIRECT_BASE}/workday`,
            };

            const result: any = await axios({
                method: 'post',
                url: tokenUrl,
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                data: qs.stringify(formData),
            });

            logInfo('OAuth creds for Workday', result.data);

            await xprisma.connections.upsert({
                where: {
                    id: tenantId,
                },
                create: {
                    id: tenantId,
                    t_id: tenantId,
                    tp_id: integrationId,
                    tp_access_token: result.data.access_token,
                    tp_refresh_token: result.data.refresh_token,
                    tp_customer_id: 'Workday_user',
                    // Per-connection tenant endpoint (same pattern as
                    // Zoho/SFDC/Pipedrive tp_account_url).
                    tp_account_url: orgUrl,
                    app_client_id: clientId || config.WORKDAY_CLIENT_ID,
                    app_client_secret: clientSecret || config.WORKDAY_CLIENT_SECRET,
                    owner_account_public_token: revertPublicKey,
                    appId: account?.apps[0].id,
                    environmentId: environmentId,
                },
                update: {
                    tp_access_token: result.data.access_token,
                    tp_refresh_token: result.data.refresh_token,
                    app_client_id: clientId || config.WORKDAY_CLIENT_ID,
                    app_client_secret: clientSecret || config.WORKDAY_CLIENT_SECRET,
                    tp_id: integrationId,
                    appId: account?.apps[0].id,
                    tp_customer_id: 'Workday_user',
                    tp_account_url: orgUrl,
                },
            });

            await sendConnectionAddedEvent(
                svixAppId,
                tenantId,
                TP_ID.workday,
                result.data.access_token,
                'Workday_user',
            );

            return processOAuthResult({
                status: true,
                revertPublicKey,
                tenantSecretToken,
                response,
                tenantId: tenantId,
                integrationName: mapIntegrationIdToIntegrationName[integrationId],
                tpCustomerId: 'Workday_user',
                redirectUrl,
            });
        } catch (error: any) {
            return processOAuthResult({
                status: false,
                error,
                revertPublicKey,
                tenantSecretToken,
                response,
                tenantId: tenantId,
                integrationName: mapIntegrationIdToIntegrationName[integrationId],
                redirectUrl,
            });
        }
    }
}

export default new WorkdayAuthHandler();
