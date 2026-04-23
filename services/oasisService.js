const axios = require('axios');
const CustomFieldDefinition = require('../models/customFieldDefinition');
const { decryptData } = require('../utils/oasisCrypto');
const { normalizeStateForOasisInsert } = require('../utils/oasisUsStateCode');

const OASIS_AUTH_URL = 'https://api.pfd.snb.com/3/auth';
const OASIS_INSERT_CUSTOMER_URL = 'https://api.pfd.snb.com/3/insertCustomer';
const OASIS_INSERT_EMPLOYEE_URL = 'https://api.pfd.snb.com/3/insertEmployee';
const OASIS_LIST_INVOICES_URL = 'https://api.pfd.snb.com/3/listInvoices';
const OASIS_REQUEST_TIMEOUT_MS = 15000;

const CUSTOMER_FIELD_MAPPING = {
    Field_1: ['CustomerName'],
    Field_5: ['WebsiteUrl'],
    Field_6: ['Phone'],
    Field_8: ['BillAddress1'],
    Field_9: ['BillAddress2'],
    Field_10: ['BillCity'],
    Field_11: ['BillState'],
    Field_12: ['BillZip'],
};

const EMPLOYEE_FIELD_MAPPING = {
    Field_1: ['FirstName'],
    Field_2: ['MiddleInit'],
    Field_3: ['LastName'],
    Field_8: ['EmailAddr'],
    Field_11: ['Phone1'],
    Field_12: ['Phone2'],
    Field_13: ['Phone3'],
    Field_15: ['LegalAddr1'],
    Field_16: ['LegalAddr2'],
    Field_17: ['LegalCity'],
    Field_18: ['State'],
    Field_19: ['ZipCode'],
    Field_21: ['minSalary'],
};

class OasisService {
    constructor(pool) {
        this.customFieldDefinitionModel = new CustomFieldDefinition(pool);
    }

    async getFieldLabelByFieldName(fieldName, entityType = 'organizations') {
        console.log('[OASIS] resolving field label', { entityType, fieldName });
        const direct = await this.customFieldDefinitionModel.getFieldLabelByFieldName(entityType, fieldName);
        if (direct) {
            console.log('[OASIS] field label resolved (direct)', { entityType, fieldName, fieldLabel: direct });
            return direct;
        }

        // Fallback for environments where field_name casing differs (Field_37 vs field_37).
        if (typeof fieldName === 'string') {
            if (fieldName.startsWith('Field_')) {
                const lower = await this.customFieldDefinitionModel.getFieldLabelByFieldName(
                    entityType,
                    fieldName.toLowerCase()
                );
                if (lower) {
                    console.log('[OASIS] field label resolved (lowercase fallback)', {
                        entityType,
                        originalFieldName: fieldName,
                        lookupFieldName: fieldName.toLowerCase(),
                        fieldLabel: lower,
                    });
                    return lower;
                }
            } else if (fieldName.startsWith('field_')) {
                const canonical = `Field_${fieldName.slice('field_'.length)}`;
                const upper = await this.customFieldDefinitionModel.getFieldLabelByFieldName(
                    entityType,
                    canonical
                );
                if (upper) {
                    console.log('[OASIS] field label resolved (canonical fallback)', {
                        entityType,
                        originalFieldName: fieldName,
                        lookupFieldName: canonical,
                        fieldLabel: upper,
                    });
                    return upper;
                }
            }
        }

        console.warn('[OASIS] field label could not be resolved', { entityType, fieldName });
        return null;
    }

    getRequiredEnv() {
        const cfg = {
            clientId: process.env.OASIS_CLIENT_ID,
            clientSecret: process.env.OASIS_CLIENT_SECRET,
            encryptionKey: process.env.OASIS_ENCRYPTION_KEY,
        };
        const missing = Object.entries(cfg)
            .filter(([, value]) => !value)
            .map(([key]) => key);

        if (missing.length > 0) {
            throw new Error(`Missing required OASIS env vars: ${missing.join(', ')}`);
        }

        return cfg;
    }

    extractEncryptedResponse(responseData) {
        if (typeof responseData === 'string' && responseData.trim()) {
            return responseData;
        }

        if (responseData && typeof responseData === 'object') {
            if (typeof responseData.data === 'string' && responseData.data.trim()) {
                return responseData.data;
            }
            if (typeof responseData.encrypted === 'string' && responseData.encrypted.trim()) {
                return responseData.encrypted;
            }
        }

        throw new Error('OASIS response is not encrypted string data');
    }

    getFirstMappedValue(payload, candidateKeys) {
        if (!payload || typeof payload !== 'object') {
            return null;
        }

        const customFields =
            payload.custom_fields && typeof payload.custom_fields === 'object'
                ? payload.custom_fields
                : {};

        for (const key of candidateKeys) {
            const topLevelValue = payload[key];
            if (topLevelValue !== undefined && topLevelValue !== null && String(topLevelValue).trim() !== '') {
                return topLevelValue;
            }

            const customFieldValue = customFields[key];
            if (
                customFieldValue !== undefined &&
                customFieldValue !== null &&
                String(customFieldValue).trim() !== ''
            ) {
                return customFieldValue;
            }
        }

        return null;
    }

    getCustomFieldValueByFieldName(payload, fieldName, fieldLabel) {
        if (!payload || typeof payload !== 'object') {
            return null;
        }
        const customFields =
            payload.custom_fields && typeof payload.custom_fields === 'object'
                ? payload.custom_fields
                : {};

        // Primary lookup: custom_fields uses admin labels as keys.
        if (fieldLabel && customFields[fieldLabel] !== undefined && customFields[fieldLabel] !== null) {
            const v = customFields[fieldLabel];
            if (String(v).trim() !== '') return v;
        }

        // Fallback 1: some payloads may still include stable field names.
        if (fieldName && customFields[fieldName] !== undefined && customFields[fieldName] !== null) {
            const v = customFields[fieldName];
            if (String(v).trim() !== '') return v;
        }

        // Fallback 2: top-level values by field name.
        if (fieldName && payload[fieldName] !== undefined && payload[fieldName] !== null) {
            const v = payload[fieldName];
            if (String(v).trim() !== '') return v;
        }

        return null;
    }

    async getAuthToken() {
        const { clientId, clientSecret, encryptionKey } = this.getRequiredEnv();

        const formData = new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: clientId,
            client_secret: clientSecret,
        });

        const response = await axios.post(OASIS_AUTH_URL, formData.toString(), {
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json',
            },
            timeout: OASIS_REQUEST_TIMEOUT_MS,
        });

        const encryptedPayload = this.extractEncryptedResponse(response.data);
        const decrypted = decryptData(encryptedPayload, encryptionKey);

        if (!decrypted || !decrypted.access_token) {
            throw new Error('Failed to decrypt OASIS auth token response');
        }

        return decrypted.access_token;
    }

    async buildInsertPayloadFromEntity(entityPayload, {
        entityType,
        fieldMapping,
        stateFieldName = null,
        stateLogPrefix = '[OASIS]',
    }) {
        const values = {};

        for (const [fieldName, sourceKeys] of Object.entries(fieldMapping)) {
            const fieldLabel = await this.getFieldLabelByFieldName(fieldName, entityType);
            if (!fieldLabel) {
                console.log(`${stateLogPrefix} skipping mapped field because label missing`, { fieldName, entityType });
                continue;
            }

            // Prefer admin-label value from custom_fields first, then fallback to legacy source keys.
            const mappedValueFromLabel = this.getCustomFieldValueByFieldName(
                entityPayload,
                fieldName,
                fieldLabel
            );
            let mappedValue =
                mappedValueFromLabel !== null
                    ? mappedValueFromLabel
                    : this.getFirstMappedValue(entityPayload, sourceKeys);

            // OASIS state columns are codeStrings (e.g. "AR"), not full names like "Arkansas".
            if (stateFieldName && fieldName === stateFieldName && mappedValue != null) {
                const stateCode = normalizeStateForOasisInsert(mappedValue);
                if (!stateCode) {
                    console.warn(`${stateLogPrefix} ${stateFieldName} state could not be mapped to a USPS code; omitting from insert`, {
                        raw: String(mappedValue).slice(0, 80),
                    });
                    continue;
                }
                mappedValue = stateCode;
            }

            // OASIS expects API column names from FIELD_MAPPING. When multiple sourceKeys are listed
            // (e.g. WorkAddress1 + BillAddress1), insert requires both — use the same ATS value for each.
            const oasisColumnKeys = Array.isArray(sourceKeys) ? sourceKeys.filter((k) => k && String(k).trim()) : [];

            console.log(`${stateLogPrefix} field mapping evaluation`, {
                fieldName,
                fieldLabel,
                oasisColumnKeys,
                usedLabelLookup: mappedValueFromLabel !== null,
                sourceKeys,
                hasMappedValue: mappedValue !== null,
                mappedValuePreview:
                    mappedValue === null || mappedValue === undefined
                        ? null
                        : String(mappedValue).slice(0, 80),
            });

            if (mappedValue === null || oasisColumnKeys.length === 0) {
                if (mappedValue !== null && oasisColumnKeys.length === 0) {
                    console.log(`${stateLogPrefix} skipping mapped field because sourceKeys empty`, { fieldName });
                }
                continue;
            }

            for (const col of oasisColumnKeys) {
                values[col] = mappedValue;
            }
        }

        return { values };
    }

    async buildInsertPayloadFromOrganization(organizationPayload) {
        const payload = await this.buildInsertPayloadFromEntity(organizationPayload, {
            entityType: 'organizations',
            fieldMapping: CUSTOMER_FIELD_MAPPING,
            stateFieldName: 'Field_11',
            stateLogPrefix: '[OASIS]',
        });

        if (organizationPayload?.id !== undefined && organizationPayload?.id !== null) {
            payload.values.CustomerId = organizationPayload.id;
        }

        return payload;
    }

    async buildInsertPayloadFromJobSeeker(jobSeekerPayload) {
        return this.buildInsertPayloadFromEntity(jobSeekerPayload, {
            entityType: 'job-seekers',
            fieldMapping: EMPLOYEE_FIELD_MAPPING,
            stateFieldName: 'Field_18',
            stateLogPrefix: '[OASIS][Employee]',
        });
    }

    async insertCustomer(payload, accessToken) {
        const { encryptionKey } = this.getRequiredEnv();
        const formData = new URLSearchParams({
            data: JSON.stringify(payload),
        });
        try {
            const response = await axios.post(OASIS_INSERT_CUSTOMER_URL, formData.toString(), {
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Accept: 'application/json',
                },
                timeout: OASIS_REQUEST_TIMEOUT_MS,
            });

            const encryptedPayload = this.extractEncryptedResponse(response.data);
            return decryptData(encryptedPayload, encryptionKey);
        } catch (error) {
            if (axios.isAxiosError(error)) {
                console.error('[OASIS] insertCustomer axios error', {
                    status: error.response?.status ?? null,
                    statusText: error.response?.statusText ?? null,
                    code: error.code ?? null,
                    message: error.message,
                    timeoutMs: OASIS_REQUEST_TIMEOUT_MS,
                    responseHeaders: error.response?.headers ?? null,
                    responseData: error.response?.data ?? null,
                    requestPayloadKeys: Object.keys(payload?.values || {}),
                });
            } else {
                console.error('[OASIS] insertCustomer unknown error', error);
            }
            throw error;
        }
    }

    async insertEmployee(payload, accessToken) {
        const { encryptionKey } = this.getRequiredEnv();
        const formData = new URLSearchParams({
            data: JSON.stringify(payload),
        });
        try {
            const response = await axios.post(OASIS_INSERT_EMPLOYEE_URL, formData.toString(), {
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Accept: 'application/json',
                },
                timeout: OASIS_REQUEST_TIMEOUT_MS,
            });

            const encryptedPayload = this.extractEncryptedResponse(response.data);
            return decryptData(encryptedPayload, encryptionKey);
        } catch (error) {
            if (axios.isAxiosError(error)) {
                console.error('[OASIS] insertEmployee axios error', {
                    status: error.response?.status ?? null,
                    statusText: error.response?.statusText ?? null,
                    code: error.code ?? null,
                    message: error.message,
                    timeoutMs: OASIS_REQUEST_TIMEOUT_MS,
                    responseHeaders: error.response?.headers ?? null,
                    responseData: error.response?.data ?? null,
                    requestPayloadKeys: Object.keys(payload?.values || {}),
                });
            } else {
                console.error('[OASIS] insertEmployee unknown error', error);
            }
            throw error;
        }
    }

    async listInvoices({ customerId, limit = 10 }) {
        if (customerId === undefined || customerId === null || String(customerId).trim() === '') {
            throw new Error('customerId is required for listInvoices');
        }

        const { encryptionKey } = this.getRequiredEnv();
        const accessToken = await this.getAuthToken();
        const requestObject = {
            criteria: {
                CustomerId: String(customerId).trim(),
            },
            options: {
                limit: Math.max(1, Math.min(500, Number(limit) || 10)),
            },
        };
        const formData = new URLSearchParams({
            data: JSON.stringify(requestObject),
        });

        console.log('[OASIS][Invoices] listInvoices request prepared', {
            customerId: String(customerId).trim(),
            limit: requestObject.options.limit,
        });

        try {
            const response = await axios.post(OASIS_LIST_INVOICES_URL, formData.toString(), {
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Accept: 'application/json',
                },
                timeout: OASIS_REQUEST_TIMEOUT_MS,
            });

            const encryptedPayload = this.extractEncryptedResponse(response.data);
            const decrypted = decryptData(encryptedPayload, encryptionKey);
            console.log('[OASIS][Invoices] listInvoices response received', {
                customerId: String(customerId).trim(),
                status: decrypted?.status ?? null,
                count: decrypted?.count ?? null,
                resultLength: Array.isArray(decrypted?.result) ? decrypted.result.length : null,
            });
            return decrypted;
        } catch (error) {
            if (axios.isAxiosError(error)) {
                console.error('[OASIS][Invoices] listInvoices axios error', {
                    customerId: String(customerId).trim(),
                    status: error.response?.status ?? null,
                    statusText: error.response?.statusText ?? null,
                    code: error.code ?? null,
                    message: error.message,
                    timeoutMs: OASIS_REQUEST_TIMEOUT_MS,
                    responseHeaders: error.response?.headers ?? null,
                    responseData: error.response?.data ?? null,
                });
            } else {
                console.error('[OASIS][Invoices] listInvoices unknown error', error);
            }
            throw error;
        }
    }

    async syncOrganization(organizationPayload) {
        console.log('[OASIS] syncOrganization started', {
            organizationId: organizationPayload?.id ?? null,
            hasCustomFields: Boolean(
                organizationPayload?.custom_fields &&
                typeof organizationPayload.custom_fields === 'object' &&
                !Array.isArray(organizationPayload.custom_fields)
            ),
            customFieldCount:
                organizationPayload?.custom_fields &&
                    typeof organizationPayload.custom_fields === 'object' &&
                    !Array.isArray(organizationPayload.custom_fields)
                    ? Object.keys(organizationPayload.custom_fields).length
                    : 0,
        });

        const accessToken = await this.getAuthToken();
        console.log('[OASIS] auth token acquired');

        const insertPayload = await this.buildInsertPayloadFromOrganization(organizationPayload);
        console.log('[OASIS] insert payload prepared', {
            payloadKeys: Object.keys(insertPayload?.values || {}),
        });

        const insertResponse = await this.insertCustomer(insertPayload, accessToken);
        console.log('[OASIS] insert customer response received', {
            hasInsertResponse: Boolean(insertResponse),
            insertIdRaw: insertResponse?.insertId ?? null,
            responseKeys: insertResponse && typeof insertResponse === 'object' ? Object.keys(insertResponse) : [],
        });

        const insertId = insertResponse?.insertId;
        if (!insertId) {
            throw new Error('OASIS insert response missing insertId');
        }

        const field30Label = await this.getFieldLabelByFieldName('Field_30');
        console.log('[OASIS] Field_30 label lookup', {
            field30Label: field30Label || null,
            insertId,
        });
        if (!field30Label) {
            throw new Error('Field label not found for Field_30');
        }

        const finalPayload = {
            values: {
                ...insertPayload.values,
                [field30Label]: insertId,
            },
        };
        console.log('[OASIS] final payload prepared for Field_30 merge', {
            field30Label,
            field30Value: insertId,
            finalPayloadKeys: Object.keys(finalPayload.values || {}),
        });

        return {
            accessToken,
            insertResponse,
            insertId,
            field30Label,
            insertPayload,
            finalPayload,
        };
    }

    async syncEmployee(jobSeekerPayload, syncTraceId = null) {
        console.log('[OASIS][Employee] syncEmployee started', {
            syncTraceId: syncTraceId || null,
            jobSeekerId: jobSeekerPayload?.id ?? null,
            hasCustomFields: Boolean(
                jobSeekerPayload?.custom_fields &&
                typeof jobSeekerPayload.custom_fields === 'object' &&
                !Array.isArray(jobSeekerPayload.custom_fields)
            ),
            customFieldCount:
                jobSeekerPayload?.custom_fields &&
                    typeof jobSeekerPayload.custom_fields === 'object' &&
                    !Array.isArray(jobSeekerPayload.custom_fields)
                    ? Object.keys(jobSeekerPayload.custom_fields).length
                    : 0,
        });

        const accessToken = await this.getAuthToken();
        console.log('[OASIS][Employee] auth token acquired', { syncTraceId: syncTraceId || null });

        const insertPayload = await this.buildInsertPayloadFromJobSeeker(jobSeekerPayload);
        console.log('[OASIS][Employee] insert payload prepared', {
            syncTraceId: syncTraceId || null,
            payloadKeys: Object.keys(insertPayload?.values || {}),
        });

        const insertResponse = await this.insertEmployee(insertPayload, accessToken);
        const insertId =
            insertResponse?.insertId ??
            insertResponse?.EmployeeId ??
            insertResponse?.employeeId ??
            insertResponse?.PrimaryKey ??
            null;
        console.log('[OASIS][Employee] insert response received', {
            syncTraceId: syncTraceId || null,
            hasInsertResponse: Boolean(insertResponse),
            insertIdRaw: insertId,
            responseKeys: insertResponse && typeof insertResponse === 'object' ? Object.keys(insertResponse) : [],
        });

        if (!insertId) {
            throw new Error('OASIS insertEmployee response missing insert id');
        }

        const field33Label = await this.getFieldLabelByFieldName('Field_33', 'job-seekers');
        console.log('[OASIS][Employee] Field_33 label lookup', {
            syncTraceId: syncTraceId || null,
            field33Label: field33Label || null,
            insertId,
        });
        if (!field33Label) {
            throw new Error('Field label not found for Field_33');
        }

        const finalPayload = {
            values: {
                ...insertPayload.values,
                [field33Label]: insertId,
            },
        };

        return {
            accessToken,
            insertResponse,
            insertId,
            field33Label,
            insertPayload,
            finalPayload,
        };
    }
}

module.exports = OasisService;
