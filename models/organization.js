// COMPLETE FIXED models/organization.js file
const bcrypt = require('bcrypt');
const { allocateRecordNumber, releaseRecordNumber, runMigrationIfNeeded } = require('../services/recordNumberService');

class Organization {
    constructor(pool) {
        this.pool = pool;
    }

    normalizeDateForPg(value) {
        if (value === null || value === undefined) return null;
        const str = String(value).trim();
        if (!str) return null;
        const parsed = new Date(str);
        if (Number.isNaN(parsed.getTime())) return null;
        return parsed.toISOString().slice(0, 10);
    }

    // Helper function to safely parse integer fields
    parseIntegerField(value) {
        if (value === null || value === undefined || value === '') {
            return null;
        }
        const parsed = parseInt(value);
        return isNaN(parsed) ? null : parsed;
    }

    // Initialize the organizations table if it doesn't exist
    async initTable() {
        let client;
        try {
            console.log('Initializing organizations table if needed...');
            client = await this.pool.connect();

            await client.query(`
                CREATE TABLE IF NOT EXISTS organizations (
                    id SERIAL PRIMARY KEY,
                    name VARCHAR(255),
                    nicknames VARCHAR(255),
                    parent_organization VARCHAR(255),
                    website VARCHAR(255),
                    status VARCHAR(50) DEFAULT 'Active',
                    contract_on_file VARCHAR(10) DEFAULT 'No',
                    contract_signed_by VARCHAR(255),
                    date_contract_signed DATE,
                    year_founded VARCHAR(4),
                    created_by INTEGER REFERENCES users(id),
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    archived_at TIMESTAMP,
                    custom_fields JSONB
                )
            `);

            // Add archived_at column if it doesn't exist (for existing tables)
            await client.query(`
                DO $$ 
                BEGIN
                    IF NOT EXISTS (
                        SELECT 1 FROM information_schema.columns 
                        WHERE table_name='organizations' AND column_name='archived_at'
                    ) THEN
                        ALTER TABLE organizations ADD COLUMN archived_at TIMESTAMP;
                    END IF;
                END $$;
            `);

            // Add archive_reason column (Deletion | Transfer) if it doesn't exist
            await client.query(`
                DO $$ 
                BEGIN
                    IF NOT EXISTS (
                        SELECT 1 FROM information_schema.columns 
                        WHERE table_name='organizations' AND column_name='archive_reason'
                    ) THEN
                        ALTER TABLE organizations ADD COLUMN archive_reason VARCHAR(50);
                    END IF;
                END $$;
            `);

            await client.query(`
                ALTER TABLE organizations ADD COLUMN IF NOT EXISTS record_number INTEGER
            `);

            // Also create a table for organization notes if it doesn't exist
            await client.query(`
                CREATE TABLE IF NOT EXISTS organization_notes (
                    id SERIAL PRIMARY KEY,
                    organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
                    text TEXT NOT NULL,
                    action VARCHAR(255),
                    about_references JSONB,
                    created_by INTEGER REFERENCES users(id),
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    note_date_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await client.query(`
                ALTER TABLE organization_notes
                ADD COLUMN IF NOT EXISTS note_date_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            `);

            // Add action and about_references columns if they don't exist (for existing tables)
            await client.query(`
                DO $$ 
                BEGIN
                    IF NOT EXISTS (
                        SELECT 1 FROM information_schema.columns 
                        WHERE table_name='organization_notes' AND column_name='action'
                    ) THEN
                        ALTER TABLE organization_notes ADD COLUMN action VARCHAR(255);
                    END IF;
                    IF NOT EXISTS (
                        SELECT 1 FROM information_schema.columns 
                        WHERE table_name='organization_notes' AND column_name='about_references'
                    ) THEN
                        ALTER TABLE organization_notes ADD COLUMN about_references JSONB;
                    END IF;
                    IF NOT EXISTS (
                        SELECT 1 FROM information_schema.columns 
                        WHERE table_name='organization_notes' AND column_name='note_date_time'
                    ) THEN
                        ALTER TABLE organization_notes ADD COLUMN note_date_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
                    END IF;
                END $$;
            `);

            // Create a table for organization history
            await client.query(`
                CREATE TABLE IF NOT EXISTS organization_history (
                    id SERIAL PRIMARY KEY,
                    organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
                    action VARCHAR(50) NOT NULL,
                    details JSONB,
                    performed_by INTEGER REFERENCES users(id),
                    performed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);

            // Indexes to speed duplicate checks (narrow queries vs full table scans)
            await client.query(`
                CREATE INDEX IF NOT EXISTS idx_organizations_website_lower_trim
                ON organizations (lower(trim(website)))
                WHERE website IS NOT NULL AND trim(website) <> ''
            `);
            await client.query(`
                CREATE INDEX IF NOT EXISTS idx_organizations_custom_fields_gin
                ON organizations USING gin (custom_fields jsonb_ops)
            `);

            await runMigrationIfNeeded(client);

            console.log('✅ Organizations tables initialized successfully');
            return true;
        } catch (error) {
            console.error('❌ Error initializing organizations tables:', error.message);
            throw error;
        } finally {
            if (client) {
                client.release();
            }
        }
    }

    // Create a new organization
    async create(organizationData) {
        const {
            name,
            nicknames,
            parent_organization,
            website,
            status,
            contract_on_file,
            contract_signed_by,
            date_contract_signed,
            year_founded,
            userId,
            custom_fields = {}   // <-- receive same name jo payload se aata hai
        } = organizationData;

        console.log("Organization model - create function input:", JSON.stringify(organizationData, null, 2));
        console.log("Custom fields received in model:", custom_fields);
        console.log("Custom fields type in model:", typeof custom_fields);

        const client = await this.pool.connect();

        try {
            // Begin transaction
            await client.query('BEGIN');

            let customFieldsJson = '{}';
            if (custom_fields) {
                if (typeof custom_fields === 'string') {
                    try {
                        JSON.parse(custom_fields);
                        customFieldsJson = custom_fields;
                    } catch (e) {
                        console.error("Invalid JSON string in custom_fields:", e);
                        customFieldsJson = '{}';
                    }
                } else if (typeof custom_fields === 'object' && !Array.isArray(custom_fields) && custom_fields !== null) {
                    try {
                        customFieldsJson = JSON.stringify(custom_fields);
                    } catch (e) {
                        console.error("Error stringifying custom_fields:", e);
                        customFieldsJson = '{}';
                    }
                }
            }

            // Debug log
            console.log("Custom fields processing:");
            console.log("  - Input custom_fields:", custom_fields);
            console.log("  - Final JSON string:", customFieldsJson);
            console.log("  - Final JSON string length:", customFieldsJson.length);
            console.log("  - Parsed keys count:", customFieldsJson !== '{}' ? Object.keys(JSON.parse(customFieldsJson)).length : 0);

            const recordNumber = await allocateRecordNumber(client, 'organization');

            // Set up insert statement with exact column names matching the database
            const insertOrgQuery = `
                INSERT INTO organizations (
                    record_number,
                    name, 
                    nicknames, 
                    parent_organization, 
                    website, 
                    status, 
                    contract_on_file, 
                    contract_signed_by, 
                    date_contract_signed, 
                    year_founded, 
                    created_by,
                    custom_fields
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
                RETURNING *
            `;

            // Set up insert values
            const values = [
                recordNumber,
                name || 'Unnamed Organization',
                nicknames,
                parent_organization,
                website,
                status,
                contract_on_file,
                contract_signed_by,
                date_contract_signed || null,
                year_founded,
                userId,
                customFieldsJson
            ];

            const result = await client.query(insertOrgQuery, values);


            const returnedOrg = result.rows[0];

            // Add an entry to history
            const historyQuery = `
                INSERT INTO organization_history (
                    organization_id,
                    action,
                    details,
                    performed_by
                )
                VALUES ($1, $2, $3, $4)
            `;

            const historyValues = [
                returnedOrg.id,
                'CREATE',
                JSON.stringify(organizationData),
                userId
            ];

            await client.query(historyQuery, historyValues);

            // Commit transaction
            await client.query('COMMIT');

            // Final check before returning
            return returnedOrg;
        } catch (error) {
            // Rollback transaction in case of error
            await client.query('ROLLBACK');
            console.error("Error in create organization:", error);
            throw error;
        } finally {
            client.release();
        }
    }

    /**
     * Create many organizations in one DB transaction (one TCP connection).
     * Uses SAVEPOINT per row so one bad row does not roll back the whole batch.
     * Skips default welcome documents — use for CSV/data-uploader imports.
     *
     * @param {Array<object>} items - Same shape as single create: name, custom_fields, snake_case columns, etc.
     * @param {number} userId
     * @param {number} [maxBatch=500] - Hard cap per request
     * @returns {Promise<{ successful: number, failed: number, errors: Array<{rowIndex:number,errors:string[]}>, created: Array<{rowIndex:number,id:number}> }>}
     */
    async bulkCreate(items, userId, maxBatch = 500) {
        if (!items || !Array.isArray(items) || items.length === 0) {
            throw new Error('items must be a non-empty array');
        }
        if (items.length > maxBatch) {
            throw new Error(`Maximum ${maxBatch} organizations per bulk-create request`);
        }

        const summary = {
            successful: 0,
            failed: 0,
            errors: [],
            created: [],
        };

        const preparedRows = items.map((organizationData) => {
            const row = organizationData || {};
            const nameVal =
                row.name && String(row.name).trim()
                    ? String(row.name).trim()
                    : 'Unnamed Organization';

            let customFieldsJson = '{}';
            if (row.custom_fields) {
                if (typeof row.custom_fields === 'string') {
                    try {
                        JSON.parse(row.custom_fields);
                        customFieldsJson = row.custom_fields;
                    } catch {
                        customFieldsJson = '{}';
                    }
                } else if (
                    typeof row.custom_fields === 'object' &&
                    !Array.isArray(row.custom_fields) &&
                    row.custom_fields !== null
                ) {
                    try {
                        customFieldsJson = JSON.stringify(row.custom_fields);
                    } catch {
                        customFieldsJson = '{}';
                    }
                }
            }

            return {
                nameVal,
                nicknames: row.nicknames ?? null,
                parent_organization: row.parent_organization ?? null,
                website: row.website ?? null,
                status: row.status ?? 'Active',
                contract_on_file: row.contract_on_file ?? 'No',
                contract_signed_by: row.contract_signed_by ?? null,
                date_contract_signed: this.normalizeDateForPg(row.date_contract_signed),
                year_founded: row.year_founded ?? null,
                customFieldsJson,
            };
        });

        const singleInsertQuery = `
            INSERT INTO organizations (
                record_number,
                name,
                nicknames,
                parent_organization,
                website,
                status,
                contract_on_file,
                contract_signed_by,
                date_contract_signed,
                year_founded,
                created_by,
                custom_fields
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
            RETURNING id, record_number, name
        `;

        const client = await this.pool.connect();

        try {
            await client.query('BEGIN');
            // Fast path: one bulk INSERT + one bulk history INSERT.
            const allocated = await client.query(
                `SELECT allocate_record_number('organization') AS num
                 FROM generate_series(1, $1::int)`,
                [preparedRows.length]
            );
            const recordNumbers = allocated.rows.map((r) => r.num);
            if (recordNumbers.length !== preparedRows.length) {
                throw new Error('Failed to allocate record numbers for organization bulk import');
            }

            const inserted = await client.query(
                `WITH input AS (
                    SELECT *
                    FROM unnest(
                        $1::int[],
                        $2::text[],
                        $3::text[],
                        $4::text[],
                        $5::text[],
                        $6::text[],
                        $7::text[],
                        $8::text[],
                        $9::date[],
                        $10::text[],
                        $11::int[],
                        $12::jsonb[]
                    ) AS t(
                        record_number,
                        name,
                        nicknames,
                        parent_organization,
                        website,
                        status,
                        contract_on_file,
                        contract_signed_by,
                        date_contract_signed,
                        year_founded,
                        created_by,
                        custom_fields
                    )
                )
                INSERT INTO organizations (
                    record_number,
                    name,
                    nicknames,
                    parent_organization,
                    website,
                    status,
                    contract_on_file,
                    contract_signed_by,
                    date_contract_signed,
                    year_founded,
                    created_by,
                    custom_fields
                )
                SELECT
                    record_number,
                    name,
                    nicknames,
                    parent_organization,
                    website,
                    status,
                    contract_on_file,
                    contract_signed_by,
                    date_contract_signed,
                    year_founded,
                    created_by,
                    custom_fields
                FROM input
                RETURNING id, record_number, name`,
                [
                    recordNumbers,
                    preparedRows.map((r) => r.nameVal),
                    preparedRows.map((r) => r.nicknames),
                    preparedRows.map((r) => r.parent_organization),
                    preparedRows.map((r) => r.website),
                    preparedRows.map((r) => r.status),
                    preparedRows.map((r) => r.contract_on_file),
                    preparedRows.map((r) => r.contract_signed_by),
                    preparedRows.map((r) => r.date_contract_signed),
                    preparedRows.map((r) => r.year_founded),
                    preparedRows.map(() => userId),
                    preparedRows.map((r) => r.customFieldsJson),
                ]
            );

            const rowIndexByRecordNumber = new Map();
            for (let i = 0; i < recordNumbers.length; i++) {
                rowIndexByRecordNumber.set(recordNumbers[i], i);
            }

            const historyIds = [];
            const historyDetails = [];

            for (const org of inserted.rows) {
                const rowIndex = rowIndexByRecordNumber.get(org.record_number);
                if (rowIndex == null) continue;
                historyIds.push(org.id);
                historyDetails.push(
                    JSON.stringify({
                        bulkImport: true,
                        name: preparedRows[rowIndex].nameVal,
                        record_number: org.record_number,
                    })
                );
                summary.created.push({ rowIndex, id: org.id });
            }
            summary.created.sort((a, b) => a.rowIndex - b.rowIndex);
            summary.successful = summary.created.length;

            if (historyIds.length > 0) {
                await client.query(
                    `INSERT INTO organization_history (
                        organization_id,
                        action,
                        details,
                        performed_by
                    )
                    SELECT
                        x.organization_id,
                        'CREATE',
                        x.details::jsonb,
                        $2
                    FROM unnest($1::int[], $3::text[]) AS x(organization_id, details)`,
                    [historyIds, userId, historyDetails]
                );
            }

            await client.query('COMMIT');
            return summary;
        } catch (error) {
            await client.query('ROLLBACK');
            // Fallback path preserves previous row-level behavior and error reporting.
            try {
                summary.successful = 0;
                summary.failed = 0;
                summary.errors = [];
                summary.created = [];
                await client.query('BEGIN');
                for (let i = 0; i < preparedRows.length; i++) {
                    const sp = `bulk_row_${i}`;
                    await client.query(`SAVEPOINT ${sp}`);
                    try {
                        const row = preparedRows[i];
                        const recordNumber = await allocateRecordNumber(client, 'organization');
                        const result = await client.query(singleInsertQuery, [
                            recordNumber,
                            row.nameVal,
                            row.nicknames,
                            row.parent_organization,
                            row.website,
                            row.status,
                            row.contract_on_file,
                            row.contract_signed_by,
                            row.date_contract_signed,
                            row.year_founded,
                            userId,
                            row.customFieldsJson,
                        ]);
                        const returnedOrg = result.rows[0];
                        await client.query(
                            `INSERT INTO organization_history (
                                organization_id,
                                action,
                                details,
                                performed_by
                            ) VALUES ($1, $2, $3, $4)`,
                            [
                                returnedOrg.id,
                                'CREATE',
                                JSON.stringify({
                                    bulkImport: true,
                                    name: row.nameVal,
                                    record_number: returnedOrg.record_number,
                                }),
                                userId,
                            ]
                        );
                        await client.query(`RELEASE SAVEPOINT ${sp}`);
                        summary.successful++;
                        summary.created.push({ rowIndex: i, id: returnedOrg.id });
                    } catch (err) {
                        await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
                        summary.failed++;
                        summary.errors.push({
                            rowIndex: i,
                            errors: [err.message || 'Unknown error'],
                        });
                    }
                }
                await client.query('COMMIT');
                return summary;
            } catch (fallbackError) {
                await client.query('ROLLBACK');
                throw fallbackError;
            }
        } finally {
            client.release();
        }
    }

    // Get all organizations with optional user filter, search and pagination.
    async getAll(userId = null, options = {}) {
        const client = await this.pool.connect();
        try {
            const q = typeof options.q === 'string' ? options.q.trim() : '';
            const limit = Number.isFinite(options.limit) ? Number(options.limit) : null;
            const offset = Number.isFinite(options.offset) ? Number(options.offset) : 0;
            let query = `
                SELECT o.*, u.name as created_by_name 
                FROM organizations o
                LEFT JOIN users u ON o.created_by = u.id
            `;

            const values = [];
            const whereClauses = [];

            // If userId is provided, filter organizations by the user that created them
            if (userId) {
                whereClauses.push(`o.created_by = $${values.length + 1}`);
                values.push(userId);
            }

            if (q) {
                whereClauses.push(`(
                    o.name ILIKE $${values.length + 1}
                    OR CAST(o.record_number AS TEXT) ILIKE $${values.length + 2}
                    OR CAST(o.id AS TEXT) = $${values.length + 3}
                )`);
                values.push(`%${q}%`, `%${q}%`, q);
            }

            if (whereClauses.length > 0) {
                query += ` WHERE ${whereClauses.join(' AND ')}`;
            }

            // Stable deterministic ordering:
            // 1) Highest record_number first (primary business ordering)
            // 2) Highest id first as a strict tie-breaker
            // This prevents "random" reshuffling when many rows share close timestamps.
            query += ` ORDER BY COALESCE(o.record_number, 0) DESC, o.id DESC`;

            if (limit !== null && limit > 0) {
                query += ` LIMIT $${values.length + 1}`;
                values.push(Math.min(Math.floor(limit), 1000));
            }
            if (offset > 0) {
                query += ` OFFSET $${values.length + 1}`;
                values.push(Math.floor(offset));
            }

            const result = await client.query(query, values);
            return result.rows;
        } catch (error) {
            throw error;
        } finally {
            client.release();
        }
    }

    /**
     * Find duplicate organizations by normalized phone (custom_fields label) and/or
     * normalized website host (top-level website + custom_fields label).
     * Uses targeted SQL — does not load the full organizations list.
     */
    async findDuplicatesForCheck({
        excludeId = null,
        normPhone = '',
        normWebsite = '',
        phoneLabel = null,
        websiteLabel = null,
    }) {
        const client = await this.pool.connect();
        try {
            const exclude =
                excludeId != null && Number.isFinite(Number(excludeId)) ? Number(excludeId) : null;

            const phoneHitsPromise =
                normPhone && phoneLabel
                    ? client.query(
                        `
                        SELECT o.id, o.name
                        FROM organizations o
                        WHERE ($1::int IS NULL OR o.id <> $1::int)
                          AND regexp_replace(
                            COALESCE(trim(o.custom_fields ->> $2), ''),
                            '[^0-9]',
                            '',
                            'g'
                          ) = $3
                        LIMIT 50
                        `,
                        [exclude, phoneLabel, normPhone]
                    )
                    : Promise.resolve({ rows: [] });

            const websiteHitsPromise =
                normWebsite && websiteLabel
                    ? client.query(
                        `
                        SELECT o.id, o.name
                        FROM organizations o
                        WHERE ($1::int IS NULL OR o.id <> $1::int)
                          AND (
                            lower(
                              regexp_replace(
                                split_part(
                                  regexp_replace(trim(COALESCE(o.website, '')), '^https?://', '', 'gi'),
                                  '/',
                                  1
                                ),
                                '^www\\.',
                                '',
                                'gi'
                              )
                            ) = $2
                            OR lower(
                              regexp_replace(
                                split_part(
                                  regexp_replace(
                                    trim(COALESCE(o.custom_fields ->> $3, '')),
                                    '^https?://',
                                    '',
                                    'gi'
                                  ),
                                  '/',
                                  1
                                ),
                                '^www\\.',
                                '',
                                'gi'
                              )
                            ) = $2
                          )
                        LIMIT 50
                        `,
                        [exclude, normWebsite, websiteLabel]
                    )
                    : Promise.resolve({ rows: [] });

            const [phoneRes, webRes] = await Promise.all([phoneHitsPromise, websiteHitsPromise]);

            return {
                phone: phoneRes.rows.map((r) => ({
                    id: r.id,
                    name: r.name || 'Unnamed',
                })),
                website: webRes.rows.map((r) => ({
                    id: r.id,
                    name: r.name || 'Unnamed',
                })),
            };
        } finally {
            client.release();
        }
    }

    // Get organization by ID, optionally checking created_by user
    async getById(id, userId = null) {
        const client = await this.pool.connect();
        try {
            let query = `
                SELECT o.*, u.name as created_by_name
                FROM organizations o
                LEFT JOIN users u ON o.created_by = u.id
                WHERE o.id = $1
            `;

            const values = [id];

            // If userId is provided, ensure the organization was created by this user
            if (userId) {
                query += ` AND o.created_by = $2`;
                values.push(userId);
            }

            const result = await client.query(query, values);
            return result.rows[0] || null;
        } catch (error) {
            throw error;
        } finally {
            client.release();
        }
    }

    // Get organizations by IDs (for TBI: orgs with approved placements)
    async getByIds(ids, userId = null) {
        if (!ids || ids.length === 0) return [];
        const client = await this.pool.connect();
        try {
            const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
            let query = `
                SELECT o.*, u.name as created_by_name
                FROM organizations o
                LEFT JOIN users u ON o.created_by = u.id
                WHERE o.id IN (${placeholders})
            `;
            const values = [...ids];
            if (userId) {
                query += ` AND o.created_by = $${ids.length + 1}`;
                values.push(userId);
            }
            query += ` ORDER BY o.name`;
            const result = await client.query(query, values);
            return result.rows;
        } catch (error) {
            throw error;
        } finally {
            client.release();
        }
    }

    // Update organization by ID
    async update(id, updateData, userId = null, userRole = null) {
        console.log(`\n=== ORGANIZATION MODEL UPDATE START ===`);
        console.log(`Organization ID: ${id}`);
        console.log(`User ID: ${userId}`);
        console.log(`User Role: ${userRole}`);
        console.log(`Update Data:`, JSON.stringify(updateData, null, 2));

        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            console.log(`Transaction started for org ${id}`);

            // First, get the organization to ensure it exists and check permissions
            const getOrgQuery = 'SELECT * FROM organizations WHERE id = $1';
            console.log(`Fetching organization ${id}...`);
            const orgResult = await client.query(getOrgQuery, [id]);

            if (orgResult.rows.length === 0) {
                console.error(`Organization ${id} not found`);
                throw new Error('Organization not found');
            }

            const organization = orgResult.rows[0];

            // Check permissions: Allow if user created the org OR user is admin/owner
            if (userId !== null && organization.created_by !== userId) {
                // Check if user is admin or owner
                const isAdminOrOwner = userRole === 'admin' || userRole === 'owner';
                if (!isAdminOrOwner) {
                    console.error(`Permission denied: User ${userId} (role: ${userRole}) cannot update org ${id} (created by ${organization.created_by})`);
                    throw new Error('You do not have permission to update this organization');
                } else {
                    console.log(`Permission granted: User ${userId} is ${userRole}, allowing update of org ${id}`);
                }
            }

            const oldState = { ...organization };
            console.log(`Old state custom_fields:`, JSON.stringify(oldState.custom_fields, null, 2));

            delete updateData.customFields;

            // Build update query dynamically
            const updateFields = [];
            const queryParams = [];
            let paramCount = 1;

            const fieldMapping = {
                parentOrganization: 'parent_organization',
                contractOnFile: 'contract_on_file',
                contractSignedBy: 'contract_signed_by',
                dateContractSigned: 'date_contract_signed',
                yearFounded: 'year_founded',
                customFields: 'custom_fields'
            };

            const allowedUpdateFields = new Set([
                'name',
                'nicknames',
                'parent_organization',
                'website',
                'status',
                'contract_on_file',
                'contract_signed_by',
                'date_contract_signed',
                'year_founded',
                'custom_fields'
            ]);

            // Handle custom fields merging
            if (updateData.customFields || updateData.custom_fields) {
                console.log(`\n--- Processing Custom Fields for org ${id} ---`);
                const customFieldsData = updateData.customFields || updateData.custom_fields;
                console.log(`Custom fields data received:`, JSON.stringify(customFieldsData, null, 2));
                console.log(`Custom fields data type:`, typeof customFieldsData);

                let newCustomFields = {};
                let existingCustomFields = {};
                let updateCustomFields = {};

                try {
                    console.log(`Raw organization.custom_fields:`, organization.custom_fields);
                    console.log(`Raw organization.custom_fields type:`, typeof organization.custom_fields);

                    existingCustomFields = typeof organization.custom_fields === 'string'
                        ? JSON.parse(organization.custom_fields || '{}')
                        : (organization.custom_fields || {});

                    console.log(`Parsed existingCustomFields:`, JSON.stringify(existingCustomFields, null, 2));
                    console.log(`Existing custom fields keys:`, Object.keys(existingCustomFields));

                    updateCustomFields = typeof customFieldsData === 'string'
                        ? JSON.parse(customFieldsData)
                        : customFieldsData;

                    console.log(`Parsed updateCustomFields:`, JSON.stringify(updateCustomFields, null, 2));
                    console.log(`Update custom fields keys:`, Object.keys(updateCustomFields));

                    // Ensure updateCustomFields is an object, not an integer or other type
                    if (typeof updateCustomFields === 'object' && updateCustomFields !== null && !Array.isArray(updateCustomFields)) {
                        newCustomFields = { ...existingCustomFields, ...updateCustomFields };
                        console.log(`✅ Merged custom fields successfully`);
                    } else {
                        console.error("❌ Warning: custom_fields data is not a valid object:", updateCustomFields);
                        newCustomFields = existingCustomFields; // Keep existing if new data is invalid
                    }
                } catch (e) {
                    console.error("❌ Error parsing custom fields:", e);
                    console.error("Error stack:", e.stack);
                    // If parsing fails, try to get existing custom fields
                    try {
                        existingCustomFields = typeof organization.custom_fields === 'string'
                            ? JSON.parse(organization.custom_fields || '{}')
                            : (organization.custom_fields || {});
                        console.log(`Recovered existingCustomFields:`, JSON.stringify(existingCustomFields, null, 2));
                    } catch (parseError) {
                        console.error("Failed to recover existingCustomFields:", parseError);
                        existingCustomFields = {};
                    }

                    // If parsing fails, ensure we still have a valid object
                    if (typeof customFieldsData === 'object' && customFieldsData !== null && !Array.isArray(customFieldsData)) {
                        newCustomFields = { ...existingCustomFields, ...customFieldsData };
                        console.log(`✅ Merged after error recovery`);
                    } else {
                        newCustomFields = existingCustomFields;
                        console.log(`Using existing custom fields only`);
                    }
                }

                // Final validation: ensure newCustomFields is always an object
                if (typeof newCustomFields !== 'object' || newCustomFields === null || Array.isArray(newCustomFields)) {
                    console.error("❌ CRITICAL: newCustomFields is not a valid object, using empty object");
                    newCustomFields = {};
                }

                // Log custom fields update for debugging
                console.log(`\n--- Custom Fields Summary for org ${id} ---`);
                console.log(`Final newCustomFields:`, JSON.stringify(newCustomFields, null, 2));
                console.log(`Final newCustomFields keys:`, Object.keys(newCustomFields));
                console.log(`Existing custom_fields:`, JSON.stringify(existingCustomFields, null, 2));
                console.log(`Update custom_fields:`, JSON.stringify(updateCustomFields, null, 2));
                console.log(`--- End Custom Fields Summary ---\n`);

                updateFields.push(`custom_fields = $${paramCount}`);
                // PostgreSQL JSONB accepts JavaScript objects directly via node-postgres
                queryParams.push(newCustomFields);
                console.log(`Added custom_fields to update query (param ${paramCount})`);
                paramCount++;

                // Remove from further processing
                delete updateData.customFields;
                delete updateData.custom_fields;
            }

            // Process all other fields
            for (const [key, value] of Object.entries(updateData)) {
                // Skip customFields and custom_fields as they're already processed
                if (key === 'customFields' || key === 'custom_fields') {
                    continue;
                }

                // Skip undefined values - don't include them in the update
                if (value === undefined) {
                    continue;
                }

                // Get the database field name (snake_case)
                const dbFieldName = fieldMapping[key] || key;

                // Skip any unsupported legacy or unknown fields
                if (!allowedUpdateFields.has(dbFieldName)) {
                    console.log(`Skipping unsupported organization update field: ${key} -> ${dbFieldName}`);
                    continue;
                }

                let paramValue = value;

                // Handle date fields - ensure null is properly handled
                if (dbFieldName === 'date_contract_signed') {
                    // If value is null, empty string, or invalid, set to null
                    if (value === null || value === '' || value === undefined) {
                        paramValue = null;
                    }
                    // paramValue is already set to value if it's valid
                }
                // Ensure paramValue is not undefined before adding
                if (paramValue === undefined) {
                    console.warn(`Warning: paramValue is undefined for field ${key} (${dbFieldName}), skipping`);
                    continue;
                }

                // Add field and parameter - ensure we always add both together
                // Log each field being added for debugging
                console.log(`Adding field: ${dbFieldName} = $${paramCount}, value:`, paramValue, `type:`, typeof paramValue);
                updateFields.push(`${dbFieldName} = $${paramCount}`);
                queryParams.push(paramValue);
                paramCount++;
            }

            updateFields.push(`updated_at = NOW()`);

            if (updateFields.length === 1) { // Only updated_at
                await client.query('ROLLBACK');
                return organization;
            }

            // Validate that we have the same number of parameters as placeholders
            // Count placeholders in updateFields (excluding updated_at which has no param)
            const fieldPlaceholders = updateFields.filter(f => f.includes('$')).length;
            if (fieldPlaceholders !== queryParams.length) {
                console.error('Parameter mismatch detected!');
                console.error('Update fields:', updateFields);
                console.error('Query params count:', queryParams.length);
                console.error('Field placeholders count:', fieldPlaceholders);
                console.error('Query params:', queryParams);
                console.error('Update data received:', updateData);
                throw new Error(`Parameter count mismatch: ${fieldPlaceholders} placeholders but ${queryParams.length} parameters`);
            }

            // Validate that all parameters are defined (not undefined)
            queryParams.forEach((param, index) => {
                if (param === undefined) {
                    console.error(`Parameter at index ${index} is undefined!`);
                    console.error('Update fields:', updateFields);
                    console.error('Query params:', queryParams);
                    throw new Error(`Parameter at index ${index} is undefined`);
                }
            });

            const updateQuery = `
                UPDATE organizations 
                SET ${updateFields.join(', ')}
                WHERE id = $${paramCount}
                RETURNING *
            `;

            queryParams.push(id);

            // Log the query and params for debugging
            console.log('Update query:', updateQuery);
            console.log('Update fields:', updateFields);
            console.log('Query params count:', queryParams.length);
            console.log('Query params:', JSON.stringify(queryParams, null, 2));
            console.log('Update data received:', JSON.stringify(updateData, null, 2));

            console.log(`\n--- Executing UPDATE query for org ${id} ---`);
            console.log(`Query:`, updateQuery);
            console.log(`Params count:`, queryParams.length);
            console.log(`Params:`, JSON.stringify(queryParams, null, 2));

            const result = await client.query(updateQuery, queryParams);
            const updatedOrganization = result.rows[0];

            console.log(`✅ Query executed successfully`);
            console.log(`Updated organization:`, {
                id: updatedOrganization.id,
                name: updatedOrganization.name,
                custom_fields_type: typeof updatedOrganization.custom_fields,
                custom_fields: updatedOrganization.custom_fields
            });

            // Add history entry
            const historyQuery = `
                INSERT INTO organization_history (
                    organization_id,
                    action,
                    details,
                    performed_by
                )
                VALUES ($1, $2, $3, $4)
            `;

            const historyValues = [
                id,
                'UPDATE',
                JSON.stringify({
                    before: oldState,
                    after: updatedOrganization
                }),
                userId || organization.created_by
            ];

            console.log(`Adding history entry...`);
            await client.query(historyQuery, historyValues);

            console.log(`Committing transaction...`);
            await client.query('COMMIT');
            console.log(`✅ Transaction committed successfully`);

            console.log(`=== ORGANIZATION MODEL UPDATE END (SUCCESS) ===\n`);
            return updatedOrganization;
            return updatedOrganization;
        } catch (error) {
            console.error(`\n❌ ERROR in organization model update for org ${id}`);
            console.error(`Error message:`, error.message);
            console.error(`Error stack:`, error.stack);
            console.error(`Full error:`, error);
            try {
                await client.query('ROLLBACK');
                console.log(`Transaction rolled back`);
            } catch (rollbackError) {
                console.error(`Failed to rollback:`, rollbackError);
            }
            console.log(`=== ORGANIZATION MODEL UPDATE END (ERROR) ===\n`);
            throw error;
        } finally {
            client.release();
            console.log(`Database connection released`);
        }
    }

    // Add a note to an organization
    async addNote(organizationId, text, userId, action = null, aboutReferences = null, noteDateTime = null) {
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');

            // Handle about_references - convert to JSONB if it's an array/object
            let aboutReferencesJson = null;
            if (aboutReferences) {
                if (typeof aboutReferences === 'string') {
                    try {
                        // Try to parse if it's a JSON string
                        const parsed = JSON.parse(aboutReferences);
                        aboutReferencesJson = Array.isArray(parsed) ? parsed : [parsed];
                    } catch (e) {
                        // If parsing fails, treat as plain string
                        aboutReferencesJson = aboutReferences;
                    }
                } else if (Array.isArray(aboutReferences)) {
                    aboutReferencesJson = aboutReferences;
                } else if (typeof aboutReferences === 'object') {
                    aboutReferencesJson = [aboutReferences];
                }
            }

            // Insert the note
            const noteQuery = `
                INSERT INTO organization_notes (organization_id, text, action, about_references, created_by, note_date_time)
                VALUES ($1, $2, $3, $4, $5, $6)
                RETURNING *
            `;

            const noteResult = await client.query(noteQuery, [
                organizationId,
                text,
                action,
                aboutReferencesJson ? JSON.stringify(aboutReferencesJson) : null,
                userId,
                noteDateTime || new Date().toISOString()
            ]);

            // Add history entry for the note
            const historyQuery = `
                INSERT INTO organization_history (
                    organization_id,
                    action,
                    details,
                    performed_by
                )
                VALUES ($1, $2, $3, $4)
            `;

            const historyValues = [
                organizationId,
                'ADD_NOTE',
                JSON.stringify({ noteId: noteResult.rows[0].id, text }),
                userId
            ];

            await client.query(historyQuery, historyValues);

            await client.query('COMMIT');

            return noteResult.rows[0];
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    async getNotes(organizationId) {
        const client = await this.pool.connect();
        try {
            // 1. Direct organization notes
            const orgNotesQuery = `
                SELECT n.*, u.name as created_by_name,
                    COALESCE(n.note_date_time, n.created_at) AS note_date_time
                FROM organization_notes n
                LEFT JOIN users u ON n.created_by = u.id
                WHERE n.organization_id = $1
                ORDER BY n.created_at DESC
            `;
            const orgResult = await client.query(orgNotesQuery, [organizationId]);
            const orgNotes = orgResult.rows.map((row) => {
                if (row.about_references && typeof row.about_references === 'string') {
                    try {
                        row.about_references = JSON.parse(row.about_references);
                    } catch (e) {
                        // If parsing fails, keep as is
                    }
                }
                return {
                    ...row,
                    source_type: 'organization',
                    source_id: null,
                    hiring_manager_display: null
                };
            });

            // 2. Notes from hiring managers affiliated with this organization
            const hmNotesQuery = `
                SELECT n.*, u.name as created_by_name,
                    COALESCE(n.note_date_time, n.created_at) AS note_date_time,
                    hm.id as hiring_manager_id,
                    hm.first_name, hm.last_name, hm.record_number
                FROM hiring_manager_notes n
                LEFT JOIN users u ON n.created_by = u.id
                INNER JOIN hiring_managers hm ON n.hiring_manager_id = hm.id
                WHERE hm.organization_id = $1
                ORDER BY n.created_at DESC
            `;
            const hmResult = await client.query(hmNotesQuery, [organizationId]);
            const hmNotes = hmResult.rows.map((row) => {
                if (row.about_references && typeof row.about_references === 'string') {
                    try {
                        row.about_references = JSON.parse(row.about_references);
                    } catch (e) {
                        // If parsing fails, keep as is
                    }
                }
                const displayName = [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || 'Unnamed';
                const recordPart = row.record_number != null ? `HM-${row.record_number}` : `HM #${row.hiring_manager_id}`;
                const hiring_manager_display = `${recordPart} ${displayName}`.trim();
                return {
                    ...row,
                    source_type: 'hiring_manager',
                    source_id: row.hiring_manager_id,
                    hiring_manager_display
                };
            });

            // 3. Merge and sort by created_at DESC
            const merged = [...orgNotes, ...hmNotes].sort(
                (a, b) => new Date(b.created_at) - new Date(a.created_at)
            );
            return merged;
        } catch (error) {
            throw error;
        } finally {
            client.release();
        }
    }

    async getHistory(organizationId) {
        const client = await this.pool.connect();
        try {
            const query = `
                SELECT h.*, u.name as performed_by_name
                FROM organization_history h
                LEFT JOIN users u ON h.performed_by = u.id
                WHERE h.organization_id = $1
                ORDER BY h.performed_at DESC
            `;

            const result = await client.query(query, [organizationId]);
            return result.rows;
        } catch (error) {
            throw error;
        } finally {
            client.release();
        }
    }

    // Get all hiring managers belonging to an organization
    async getHiringManagers(organizationId) {
        const client = await this.pool.connect();
        try {
            const query = `
                SELECT hm.*, CONCAT(hm.last_name, ', ', hm.first_name) AS full_name
                FROM hiring_managers hm
                WHERE hm.organization_id = $1
                ORDER BY hm.created_at DESC
            `;
            const result = await client.query(query, [organizationId]);
            return result.rows;
        } catch (error) {
            throw error;
        } finally {
            client.release();
        }
    }

    async getJobs(organizationId) {
        const client = await this.pool.connect();
        try {
            const query = `
                SELECT j.*
                FROM jobs j
                WHERE j.organization_id = $1
                ORDER BY j.created_at DESC
            `;
            const result = await client.query(query, [organizationId]);
            return result.rows;
        } catch (error) {
            throw error;
        } finally {
            client.release();
        }
    }

    /** Get placement IDs for this organization (placements whose job belongs to this org). */
    async getPlacementIdsByOrganizationId(organizationId) {
        const client = await this.pool.connect();
        try {
            const query = `
                SELECT p.id
                FROM placements p
                INNER JOIN jobs j ON p.job_id = j.id
                WHERE j.organization_id = $1
            `;
            const result = await client.query(query, [organizationId]);
            return result.rows.map((row) => row.id);
        } catch (error) {
            throw error;
        } finally {
            client.release();
        }
    }

    // Get dependency counts and detailed records for an organization
    async getDependencyCounts(id) {
        const client = await this.pool.connect();
        try {
            const CustomFieldDefinition = require('./customFieldDefinition');
            const cfModel = new CustomFieldDefinition(this.pool);

            // Ensure id is an integer for database queries
            const orgId = typeof id === 'string' ? parseInt(id, 10) : id;
            if (isNaN(orgId)) {
                throw new Error(`Invalid organization ID: ${id}`);
            }
            const orgIdStr = String(orgId);

            // Get organization name to check in custom_fields
            const orgResult = await client.query('SELECT name FROM organizations WHERE id = $1', [orgId]);
            if (orgResult.rows.length === 0) {
                throw new Error('Organization not found');
            }
            const orgName = orgResult.rows[0].name;

            console.log(`Getting dependency counts for organization: ${orgName} (ID: ${orgId})`);

            // Resolve Custom Field Labels
            const hmLabel = await cfModel.getFieldLabelByFieldName('hiring-managers', 'Field_3');
            const jobLabel = await cfModel.getFieldLabelByFieldName('jobs', 'Field_2');
            const jsLabel = await cfModel.getFieldLabelByFieldName('job-seekers', 'Field_5');
            const leadLabel = await cfModel.getFieldLabelByFieldName('leads', 'Field_6');
            const placementLabel = await cfModel.getFieldLabelByFieldName('placements', 'Field_22');

            // 1. Hiring Managers (Check both organization_id and custom_fields->>hmLabel)
            let hmQuery;
            if (hmLabel) {
                hmQuery = await client.query(
                    `SELECT id, first_name, last_name, email, title, created_at 
                     FROM hiring_managers 
                     WHERE (organization_id = $1 OR custom_fields->>$2 = $3) 
                     AND status != 'Archived'
                     ORDER BY created_at DESC`,
                    [orgId, hmLabel, orgIdStr]
                );
            } else {
                hmQuery = await client.query(
                    `SELECT id, first_name, last_name, email, title, created_at 
                     FROM hiring_managers 
                     WHERE organization_id = $1 AND status != 'Archived'
                     ORDER BY created_at DESC`,
                    [orgId]
                );
            }

            // 2. Jobs (Check both organization_id and custom_fields->>jobLabel)
            let jobQuery;
            if (jobLabel) {
                jobQuery = await client.query(
                    `SELECT id, job_title, created_at 
                     FROM jobs 
                     WHERE (organization_id = $1 OR custom_fields->>$2 = $3) 
                     AND status != 'Archived'
                     ORDER BY created_at DESC`,
                    [orgId, jobLabel, orgIdStr]
                );
            } else {
                jobQuery = await client.query(
                    `SELECT id, job_title, created_at 
                     FROM jobs 
                     WHERE organization_id = $1 AND status != 'Archived'
                     ORDER BY created_at DESC`,
                    [orgId]
                );
            }

            // 3. Job Seekers (Check custom_fields->>jsLabel)
            let jsQuery;
            if (jsLabel) {
                jsQuery = await client.query(
                    `SELECT id, first_name, last_name, created_at
                     FROM job_seekers
                     WHERE custom_fields->>$1 = $2
                     AND (status IS NULL OR status != 'Archived')
                     ORDER BY created_at DESC`,
                    [jsLabel, orgIdStr]
                );
            } else {
                jsQuery = { rows: [] };
            }

            // 4. Leads (Check both organization_id and custom_fields->>leadLabel)
            let leadQuery;
            if (leadLabel) {
                leadQuery = await client.query(
                    `SELECT id, first_name, last_name, email, status, created_at
                     FROM leads
                     WHERE (organization_id = $1 OR custom_fields->>$2 = $3) 
                     AND (status IS NULL OR status != 'Archived')
                     ORDER BY created_at DESC`,
                    [orgId, leadLabel, orgIdStr]
                );
            } else {
                leadQuery = await client.query(
                    `SELECT id, first_name, last_name, email, status, created_at
                     FROM leads
                     WHERE organization_id = $1 AND (status IS NULL OR status != 'Archived')
                     ORDER BY created_at DESC`,
                    [orgId]
                );
            }

            // 5. Placements (Check linked jobs OR custom_fields->>placementLabel)
            let placementQuery;
            if (placementLabel) {
                placementQuery = await client.query(
                    `SELECT p.id, p.job_seeker_id, p.job_id, 
                            js.first_name as job_seeker_first_name, js.last_name as job_seeker_last_name,
                            j.job_title, p.created_at
                     FROM placements p
                     LEFT JOIN jobs j ON p.job_id = j.id
                     LEFT JOIN job_seekers js ON p.job_seeker_id = js.id
                     WHERE (j.organization_id = $1 OR p.custom_fields->>$2 = $3) 
                     AND p.status != 'Archived'
                     ORDER BY p.created_at DESC`,
                    [orgId, placementLabel, orgIdStr]
                );
            } else {
                placementQuery = await client.query(
                    `SELECT p.id, p.job_seeker_id, p.job_id, 
                            js.first_name as job_seeker_first_name, js.last_name as job_seeker_last_name,
                            j.job_title, p.created_at
                     FROM placements p
                     JOIN jobs j ON p.job_id = j.id
                     LEFT JOIN job_seekers js ON p.job_seeker_id = js.id
                     WHERE j.organization_id = $1 AND p.status != 'Archived'
                     ORDER BY p.created_at DESC`,
                    [orgId]
                );
            }

            // Get Tasks directly linked via organization_id
            const taskQuery = await client.query(
                `SELECT id, title, status, due_date, created_at
                 FROM tasks
                 WHERE organization_id = $1 AND status != 'Archived'
                 ORDER BY created_at DESC`,
                [orgId]
            );

            // Get Child Organizations
            const childOrgQuery = await client.query(
                `SELECT id, name, created_at 
                 FROM organizations 
                 WHERE parent_organization = $1 
                 AND status != 'Archived' 
                 AND id != $2
                 ORDER BY created_at DESC`,
                [orgIdStr, orgId]
            );

            // Direct organization notes/documents (remain attached to this org record).
            const noteCountQuery = await client.query(
                `SELECT COUNT(*)::int AS count FROM organization_notes WHERE organization_id = $1`,
                [orgId]
            );
            const documentCountQuery = await client.query(
                `SELECT COUNT(*)::int AS count
                 FROM documents
                 WHERE entity_type = 'organization' AND entity_id = $1`,
                [orgId]
            );

            const hiringManagers = hmQuery.rows.map(hm => ({
                id: hm.id,
                name: `${hm.first_name || ''} ${hm.last_name || ''}`.trim() || 'Unnamed',
                email: hm.email || null,
                title: hm.title || null,
                type: 'hiring_manager'
            }));

            const jobs = jobQuery.rows.map(job => ({
                id: job.id,
                name: job.job_title || 'Untitled',
                type: 'job'
            }));

            const placements = placementQuery.rows.map(placement => {
                const jobSeekerName = placement.job_seeker_first_name || placement.job_seeker_last_name
                    ? `${placement.job_seeker_first_name || ''} ${placement.job_seeker_last_name || ''}`.trim()
                    : 'Unnamed';
                return {
                    id: placement.id,
                    name: `${jobSeekerName} - ${placement.job_title || 'Untitled'}`,
                    job_seeker_id: placement.job_seeker_id,
                    job_id: placement.job_id,
                    type: 'placement'
                };
            });

            const jobSeekers = jsQuery.rows.map(js => ({
                id: js.id,
                name: `${js.first_name || ''} ${js.last_name || ''}`.trim() || 'Unnamed',
                type: 'job_seeker'
            }));

            const childOrganizations = childOrgQuery.rows.map(org => ({
                id: org.id,
                name: org.name || 'Unnamed',
                type: 'organization'
            }));

            const tasks = taskQuery.rows.map(task => ({
                id: task.id,
                name: task.title || 'Untitled',
                status: task.status || null,
                due_date: task.due_date || null,
                type: 'task'
            }));

            const leads = leadQuery.rows.map(lead => ({
                id: lead.id,
                name: `${lead.first_name || ''} ${lead.last_name || ''}`.trim() || 'Unnamed',
                email: lead.email || null,
                status: lead.status || null,
                type: 'lead'
            }));

            return {
                hiring_managers: hiringManagers.length,
                jobs: jobs.length,
                job_seekers: jobSeekers.length,
                placements: placements.length,
                child_organizations: childOrganizations.length,
                tasks: tasks.length,
                leads: leads.length,
                notes: noteCountQuery.rows[0]?.count || 0,
                documents: documentCountQuery.rows[0]?.count || 0,
                details: {
                    hiring_managers: hiringManagers,
                    jobs: jobs,
                    job_seekers: jobSeekers,
                    placements: placements,
                    child_organizations: childOrganizations,
                    tasks,
                    leads,
                    notes: [],
                    documents: []
                }
            };
        } catch (error) {
            console.error('Error getting dependency counts:', error);
            throw error;
        } finally {
            client.release();
        }
    }

    // Get archived dependency records that were archived via organization cascade (matched by archive_reason JSON object).
    async getArchivedCascadeDependenciesForUnarchive(id) {
        const client = await this.pool.connect();
        try {
            const orgId = typeof id === 'string' ? parseInt(id, 10) : id;
            if (isNaN(orgId)) {
                throw new Error(`Invalid organization ID: ${id}`);
            }
            const orgIdStr = String(orgId);

            const hmQuery = await client.query(
                `SELECT id, first_name, last_name, email, title
                 FROM hiring_managers
                 WHERE status = 'Archived'
                   AND (
                     regexp_replace(COALESCE(archive_reason, ''), '\\s', '', 'g') LIKE ('%"organization_id":"' || $1 || '"%')
                     OR regexp_replace(COALESCE(archive_reason, ''), '\\s', '', 'g') LIKE ('%"organization_id":' || $1 || '%')
                   )
                 ORDER BY id DESC`,
                [orgIdStr]
            );

            const jobQuery = await client.query(
                `SELECT id, job_title
                 FROM jobs
                 WHERE status = 'Archived'
                   AND (
                     regexp_replace(COALESCE(archive_reason, ''), '\\s', '', 'g') LIKE ('%"organization_id":"' || $1 || '"%')
                     OR regexp_replace(COALESCE(archive_reason, ''), '\\s', '', 'g') LIKE ('%"organization_id":' || $1 || '%')
                   )
                 ORDER BY id DESC`,
                [orgIdStr]
            );

            const hiringManagers = hmQuery.rows.map((hm) => ({
                id: hm.id,
                name: `${hm.first_name || ''} ${hm.last_name || ''}`.trim() || 'Unnamed',
                email: hm.email || null,
                title: hm.title || null,
                type: 'hiring_manager',
            }));
            const jobs = jobQuery.rows.map((job) => ({
                id: job.id,
                name: job.job_title || 'Untitled',
                type: 'job',
            }));

            return {
                hiring_managers: hiringManagers.length,
                jobs: jobs.length,
                details: {
                    hiring_managers: hiringManagers,
                    jobs,
                },
            };
        } finally {
            client.release();
        }
    }

    async delete(id, userId = null) {
        const client = await this.pool.connect();
        try {
            // Begin transaction
            await client.query('BEGIN');

            // First, get the organization to ensure it exists and for audit
            const getOrgQuery = 'SELECT * FROM organizations WHERE id = $1';
            const orgResult = await client.query(getOrgQuery, [id]);

            if (orgResult.rows.length === 0) {
                throw new Error('Organization not found');
            }

            const organization = orgResult.rows[0];

            // If userId is provided (not admin/owner), check permission
            if (userId !== null && organization.created_by !== userId) {
                throw new Error('You do not have permission to delete this organization');
            }

            // Add an entry to history before deleting
            const historyQuery = `
                INSERT INTO organization_history (
                    organization_id,
                    action,
                    details,
                    performed_by
                )
                VALUES ($1, $2, $3, $4)
            `;

            const historyValues = [
                id,
                'DELETE',
                JSON.stringify(organization),
                userId || organization.created_by // Use original creator if no specific user
            ];

            await client.query(historyQuery, historyValues);

            if (organization.record_number != null) {
                await releaseRecordNumber(client, 'organization', organization.record_number);
            }

            // Delete the organization
            const deleteQuery = 'DELETE FROM organizations WHERE id = $1 RETURNING *';
            const result = await client.query(deleteQuery, [id]);

            // Commit transaction
            await client.query('COMMIT');

            return result.rows[0];
        } catch (error) {
            // Rollback transaction in case of error
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    // Cascade Archive: Archives the organization and all linked records
    async archiveCascade(id, userId, archiveReason = 'Cascade Deletion') {
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            // Allow long-running cascade
            await client.query("SET statement_timeout = '120000'"); // 2 minutes

            const CustomFieldDefinition = require('./customFieldDefinition');
            const cfModel = new CustomFieldDefinition(this.pool);

            // Ensure id is an integer for database queries
            const orgId = typeof id === 'string' ? parseInt(id, 10) : id;
            if (isNaN(orgId)) {
                throw new Error(`Invalid organization ID: ${id}`);
            }

            // Get organization name
            const orgResult = await client.query('SELECT name FROM organizations WHERE id = $1', [orgId]);
            if (orgResult.rows.length === 0) {
                throw new Error('Organization not found');
            }

            const timestamp = new Date();
            const orgIdStr = String(orgId);
            // Structured archive reason for dependency records archived due to organization cascade.
            const dependencyArchiveReason = JSON.stringify({
                reason: String(archiveReason || 'Cascade Deletion'),
                organization_id: String(orgId),
            });
            // organizations.archive_reason remains short text status.

            // Resolve Labels
            const hmLabel = await cfModel.getFieldLabelByFieldName('hiring-managers', 'Field_3');
            const jobLabel = await cfModel.getFieldLabelByFieldName('jobs', 'Field_2');
            const jsLabel = await cfModel.getFieldLabelByFieldName('job-seekers', 'Field_5');
            const leadLabel = await cfModel.getFieldLabelByFieldName('leads', 'Field_6');
            const placementLabel = await cfModel.getFieldLabelByFieldName('placements', 'Field_22');
            const parentOrgLabel = await cfModel.getFieldLabelByFieldName('organizations', 'Field_4');

            // 1. Archive Hiring Managers (Match ID or Custom Field)
            if (hmLabel) {
                await client.query(`
                    UPDATE hiring_managers 
                    SET status = 'Archived', 
                        archived_at = $2, 
                        archive_reason = $3, 
                        updated_at = $2
                    WHERE (organization_id = $1 OR custom_fields->>$4 = $5) AND status != 'Archived'
                `, [orgId, timestamp, dependencyArchiveReason, hmLabel, orgIdStr]);
            } else {
                await client.query(`
                    UPDATE hiring_managers 
                    SET status = 'Archived', 
                        archived_at = $2, 
                        archive_reason = $3, 
                        updated_at = $2
                    WHERE organization_id = $1 AND status != 'Archived'
                `, [orgId, timestamp, dependencyArchiveReason]);
            }

            // 2. Archive Jobs (Match ID or Custom Field)
            if (jobLabel) {
                await client.query(`
                    UPDATE jobs 
                    SET status = 'Archived', 
                        archived_at = $2, 
                        archive_reason = $3, 
                        updated_at = $2
                    WHERE (organization_id = $1 OR custom_fields->>$4 = $5) AND status != 'Archived'
                `, [orgId, timestamp, dependencyArchiveReason, jobLabel, orgIdStr]);
            } else {
                await client.query(`
                    UPDATE jobs 
                    SET status = 'Archived', 
                        archived_at = $2, 
                        archive_reason = $3, 
                        updated_at = $2
                    WHERE organization_id = $1 AND status != 'Archived'
                `, [orgId, timestamp, dependencyArchiveReason]);
            }

            // 3. Update Job Seekers (Empty Field_5)
            if (jsLabel) {
                await client.query(`
                    UPDATE job_seekers
                    SET custom_fields = custom_fields || jsonb_build_object($3, ''),
                        updated_at = $2
                    WHERE custom_fields->>$3 = $1 AND (status IS NULL OR status != 'Archived')
                `, [orgIdStr, timestamp, jsLabel]);
            }

            // 4. Update Leads (Empty Field_6)
            if (leadLabel) {
                await client.query(`
                    UPDATE leads
                    SET custom_fields = custom_fields || jsonb_build_object($3, ''),
                        updated_at = $2
                    WHERE (organization_id = $4 OR custom_fields->>$3 = $1) AND (status IS NULL OR status != 'Archived')
                `, [orgIdStr, timestamp, leadLabel, orgId]);
            }

            // 5. Update Placements (Empty Field_22)
            if (placementLabel) {
                await client.query(`
                    UPDATE placements
                    SET custom_fields = custom_fields || jsonb_build_object($3, ''),
                        updated_at = $2
                    WHERE (custom_fields->>$3 = $1 OR job_id IN (SELECT id FROM jobs WHERE organization_id = $4))
                    AND status != 'Archived'
                `, [orgIdStr, timestamp, placementLabel, orgId]);
            }

            // 6. Update Child Organizations (Empty parent_organization)
            if (parentOrgLabel) {
                await client.query(`
                    UPDATE organizations 
                    SET custom_fields = custom_fields || jsonb_build_object($3, ''),
                        updated_at = $2
                    WHERE (custom_fields->>$3 = $1 OR parent_organization = $4) AND id != $1
                `, [orgIdStr, timestamp, parentOrgLabel, orgId]);
            }

            // 7. Archive the Organization itself
            const result = await client.query(`
                UPDATE organizations 
                SET status = 'Archived', 
                    archived_at = $2, 
                    archive_reason = $3, 
                    updated_at = $2
                WHERE id = $1
                RETURNING *
            `, [orgId, timestamp, archiveReason]);

            // Add history entry
            await client.query(`
                INSERT INTO organization_history (organization_id, action, details, performed_by)
                VALUES ($1, 'ARCHIVE_CASCADE', $3, $2)
            `, [orgId, userId, JSON.stringify({ reason: archiveReason, original_record: result.rows[0] })]);

            await client.query('COMMIT');
            return result.rows[0];
        } catch (error) {
            try { await client.query('ROLLBACK'); } catch (e) {}
            throw error;
        } finally {
            client.release();
        }
    }
}

module.exports = Organization;