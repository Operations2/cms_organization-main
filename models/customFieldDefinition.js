// models/customFieldDefinition.js

const FIELD_LABEL_CACHE_TTL_MS = 2 * 60 * 1000;
const fieldLabelCache = new Map();
const fieldLabelInflight = new Map();

function fieldLabelCacheKey(entityType, fieldName) {
    return `${String(entityType)}\0${String(fieldName)}`;
}

function clearFieldLabelCacheEntry(entityType, fieldName) {
    const key = fieldLabelCacheKey(entityType, fieldName);
    fieldLabelCache.delete(key);
    fieldLabelInflight.delete(key);
}

/**
 * Collapse admin section slugs (e.g. jobs-direct-hire) to the physical JSONB bucket (e.g. jobs).
 * Aligns with entityCustomFieldsController.normalizeEntityType.
 */
function normalizeEntityTypeForCustomFieldsTable(rawEntityType) {
    const s = String(rawEntityType || '')
        .trim()
        .toLowerCase()
        .replace(/_/g, '-');
    const aliases = {
        'jobs-direct-hire': 'jobs',
        'jobs-executive-search': 'jobs',
        'placements-direct-hire': 'placements',
        'placements-executive-search': 'placements',
    };
    return aliases[s] || s;
}

/** Whitelist: normalized slug → table with custom_fields JSONB */
const CUSTOM_FIELDS_TABLE_BY_ENTITY = Object.freeze({
    organizations: 'organizations',
    jobs: 'jobs',
    'job-seekers': 'job_seekers',
    'hiring-managers': 'hiring_managers',
    leads: 'leads',
    placements: 'placements',
    tasks: 'tasks',
});

function getCustomFieldsTableForEntityType(entityType) {
    const key = normalizeEntityTypeForCustomFieldsTable(entityType);
    return CUSTOM_FIELDS_TABLE_BY_ENTITY[key] || null;
}

class CustomFieldDefinition {
    constructor(pool) {
        this.pool = pool;
    }

    // Initialize the custom_field_definitions table
    async initTable() {
        let client;
        try {
            console.log('Initializing custom_field_definitions table if needed...');
            client = await this.pool.connect();

            // Update the main table to include updated_by field
            await client.query(`
                CREATE TABLE IF NOT EXISTS custom_field_definitions (
                    id SERIAL PRIMARY KEY,
                    entity_type VARCHAR(50) NOT NULL,
                    field_name VARCHAR(100) NOT NULL,
                    field_label VARCHAR(255) NOT NULL,
                    field_type VARCHAR(50) NOT NULL DEFAULT 'text',
                    is_required BOOLEAN DEFAULT false,
                    is_hidden BOOLEAN DEFAULT false,
                    sort_order INTEGER DEFAULT 0,
                    options JSONB,
                    placeholder VARCHAR(255),
                    default_value TEXT,
                    validation_rules JSONB,
                    lookup_type VARCHAR(50),
                    created_by INTEGER REFERENCES users(id),
                    updated_by INTEGER REFERENCES users(id),
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE(entity_type, field_name)
                )
            `);

            // Add updated_by column if it doesn't exist (for existing installations)
            await client.query(`
                ALTER TABLE custom_field_definitions 
                ADD COLUMN IF NOT EXISTS updated_by INTEGER REFERENCES users(id)
            `);

            // Add lookup_type column if it doesn't exist (for existing installations)
            await client.query(`
                ALTER TABLE custom_field_definitions 
                ADD COLUMN IF NOT EXISTS lookup_type VARCHAR(50)
            `);

            // Add is_read_only and sub_field_ids for new field types (composite, read-only)
            await client.query(`
                ALTER TABLE custom_field_definitions 
                ADD COLUMN IF NOT EXISTS is_read_only BOOLEAN DEFAULT false
            `);
            await client.query(`
                ALTER TABLE custom_field_definitions 
                ADD COLUMN IF NOT EXISTS sub_field_ids JSONB
            `);

            // Create history table for tracking changes
            await client.query(`
                CREATE TABLE IF NOT EXISTS custom_field_definition_history (
                    id SERIAL PRIMARY KEY,
                    field_definition_id INTEGER NOT NULL REFERENCES custom_field_definitions(id) ON DELETE CASCADE,
                    action VARCHAR(50) NOT NULL,
                    old_values JSONB,
                    new_values JSONB,
                    changed_fields TEXT[],
                    performed_by INTEGER REFERENCES users(id),
                    performed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);

            // Auto-correct existing invalid records: fields that are both Hidden and Required
            // Preference: Keep required=true, set hidden=false
            await client.query(`
                UPDATE custom_field_definitions
                SET is_hidden = false, updated_at = CURRENT_TIMESTAMP
                WHERE is_required = true AND is_hidden = true
            `);

            console.log('✅ Custom field definitions table initialized successfully');
            return true;
        } catch (error) {
            console.error('❌ Error initializing custom field definitions table:', error.message);
            throw error;
        } finally {
            if (client) {
                client.release();
            }
        }
    }

    /**
     * Case-insensitive duplicate detection per entity_type (module).
     * @param {import('pg').PoolClient} client
     * @returns {Promise<{ id: number, field_name: string, field_label: string }|null>}
     */
    async findConflictingFieldLabelRow(client, entityType, fieldLabel, excludeId) {
        const trimmed = String(fieldLabel || '').trim();
        if (!trimmed) return null;
        const result = await client.query(
            `SELECT id, field_name, field_label
             FROM custom_field_definitions
             WHERE entity_type = $1
               AND LOWER(TRIM(field_label)) = LOWER(TRIM($2::text))
               AND ($3::int IS NULL OR id <> $3::int)
             LIMIT 1`,
            [entityType, trimmed, excludeId == null ? null : Number(excludeId)]
        );
        return result.rows[0] || null;
    }

    /** Pool-based wrapper for read-only duplicate checks (e.g. live admin validation). */
    async getConflictingFieldLabelForCheck(entityType, fieldLabel, excludeId) {
        const client = await this.pool.connect();
        try {
            return await this.findConflictingFieldLabelRow(client, entityType, fieldLabel, excludeId);
        } finally {
            client.release();
        }
    }

    /**
     * Set-based JSONB key rename on the mapped table's custom_fields column.
     * jobs-direct-hire / jobs-executive-search → jobs; placement variants → placements.
     * No-op when entity has no custom_fields table (e.g. planner, goals-quotas).
     */
    async batchRenameCustomFieldJsonKeys(client, entityType, oldLabel, newLabel) {
        const table = getCustomFieldsTableForEntityType(entityType);
        const oldKey = String(oldLabel || '').trim();
        const newKey = String(newLabel || '').trim();
        if (!table || !oldKey || !newKey || oldKey === newKey) {
            return { rowsUpdated: 0, table: table || null };
        }
        const r = await client.query(
            `UPDATE ${table}
             SET custom_fields =
               (custom_fields - $1::text)
               || jsonb_build_object($2::text, custom_fields -> $1::text)
             WHERE custom_fields ? $1::text`,
            [oldKey, newKey]
        );
        return { rowsUpdated: r.rowCount || 0, table };
    }

    clearFieldLabelCacheForField(entityType, fieldName) {
        clearFieldLabelCacheEntry(entityType, fieldName);
    }

    // Create a new custom field definition
    async create(fieldData) {
        const {
            entityType,
            fieldName,
            fieldLabel,
            fieldType,
            isRequired,
            isHidden,
            isReadOnly,
            sortOrder,
            options,
            placeholder,
            defaultValue,
            validationRules,
            lookupType,
            subFieldIds,
            userId
        } = fieldData;

        const effectiveRequired = isReadOnly ? false : (isRequired || false);

        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            const existingCountResult = await client.query(
                `SELECT COUNT(*)::int AS total
                 FROM custom_field_definitions
                 WHERE entity_type = $1`,
                [entityType]
            );
            const totalExisting = Number(existingCountResult.rows[0]?.total || 0);
            if (totalExisting >= 500) {
                throw new Error('Maximum limit reached: You can only add up to 500 fields per section.');
            }

            const trimmedLabel = String(fieldLabel || '').trim();
            if (!trimmedLabel) {
                throw new Error('Field label must be a non-empty string');
            }
            const labelConflict = await this.findConflictingFieldLabelRow(
                client,
                entityType,
                trimmedLabel,
                null
            );
            if (labelConflict) {
                const err = new Error(
                    `Duplicate field label "${trimmedLabel}" — already used by ${labelConflict.field_name}`
                );
                err.code = 'DUPLICATE_FIELD_LABEL';
                err.conflictingFieldName = labelConflict.field_name;
                throw err;
            }

            const nextSortOrderResult = await client.query(
                `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_sort_order
                 FROM custom_field_definitions
                 WHERE entity_type = $1`,
                [entityType]
            );
            const nextSortOrder = Number(nextSortOrderResult.rows[0]?.next_sort_order) || 1;

            const query = `
                INSERT INTO custom_field_definitions (
                    entity_type, field_name, field_label, field_type,
                    is_required, is_hidden, is_read_only, sort_order, options,
                    placeholder, default_value, validation_rules, lookup_type, sub_field_ids,
                    created_by, updated_by
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)
                RETURNING *
            `;

            const values = [
                entityType,
                fieldName,
                trimmedLabel,
                fieldType || 'text',
                effectiveRequired,
                isHidden || false,
                Boolean(isReadOnly),
                nextSortOrder,
                options ? JSON.stringify(options) : null,
                placeholder,
                defaultValue,
                validationRules ? JSON.stringify(validationRules) : null,
                lookupType || null,
                subFieldIds && Array.isArray(subFieldIds) ? JSON.stringify(subFieldIds) : null,
                userId
            ];

            const result = await client.query(query, values);
            const newField = result.rows[0];

            // Add history entry for creation
            await this.addHistoryEntry(client, newField.id, 'CREATE', null, newField, userId);

            await client.query('COMMIT');
            return newField;
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    // Get all custom field definitions for an entity type
    async getByEntityType(entityType) {
        const client = await this.pool.connect();
        try {
            const query = `
                SELECT cfd.*, 
                       u.name as created_by_name,
                       u2.name as updated_by_name
                FROM custom_field_definitions cfd
                LEFT JOIN users u ON cfd.created_by = u.id
                LEFT JOIN users u2 ON cfd.updated_by = u2.id
                WHERE cfd.entity_type = $1
                ORDER BY cfd.sort_order, cfd.created_at
            `;

            const result = await client.query(query, [entityType]);
            return result.rows;
        } catch (error) {
            throw error;
        } finally {
            client.release();
        }
    }

    // Update a custom field definition with enhanced history tracking
    async update(id, updateData, userId) {
        if (!id || !Number.isInteger(Number(id)) || Number(id) <= 0) {
            throw new Error('Invalid custom field ID');
        }

        if (!updateData || Object.keys(updateData).length === 0) {
            throw new Error('No update data provided');
        }

        if (!userId || !Number.isInteger(Number(userId)) || Number(userId) <= 0) {
            throw new Error('Invalid user ID');
        }

        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');

            // First get the current field data for history
            const currentFieldQuery = 'SELECT * FROM custom_field_definitions WHERE id = $1';
            const currentFieldResult = await client.query(currentFieldQuery, [id]);

            if (currentFieldResult.rows.length === 0) {
                throw new Error('Custom field definition not found');
            }

            const oldValues = currentFieldResult.rows[0];

            // Read-only: when true, required must be false
            if (updateData.isReadOnly === true) {
                updateData.isRequired = false;
            }

            // Critical: Validate Hidden & Required mutual exclusivity before update
            const finalIsRequired = updateData.isRequired !== undefined 
                ? updateData.isRequired 
                : oldValues.is_required;
            const finalIsHidden = updateData.isHidden !== undefined 
                ? updateData.isHidden 
                : oldValues.is_hidden;

            // Enforce mutual exclusivity: if both would be true, prefer setting hidden to false
            if (finalIsRequired === true && finalIsHidden === true) {
                if (updateData.isRequired !== undefined && updateData.isRequired === true) {
                    updateData.isHidden = false;
                } else if (updateData.isHidden !== undefined && updateData.isHidden === true) {
                    updateData.isRequired = false;
                } else {
                    updateData.isHidden = false;
                }
            }

            if (updateData.fieldLabel !== undefined) {
                const trimmedLbl = String(updateData.fieldLabel).trim();
                if (!trimmedLbl) {
                    throw new Error('Field label must be a non-empty string');
                }
                updateData.fieldLabel = trimmedLbl;
                const conflictRow = await this.findConflictingFieldLabelRow(
                    client,
                    oldValues.entity_type,
                    trimmedLbl,
                    id
                );
                if (conflictRow) {
                    const err = new Error(
                        `Duplicate field label "${trimmedLbl}" — already used by ${conflictRow.field_name}`
                    );
                    err.code = 'DUPLICATE_FIELD_LABEL';
                    err.conflictingFieldName = conflictRow.field_name;
                    throw err;
                }
            }

            // Build the update query dynamically
            const updateFields = [];
            const queryParams = [];
            let paramCount = 1;

            // Field mapping from frontend to database
            const fieldMapping = {
                fieldName: 'field_name',
                fieldLabel: 'field_label',
                fieldType: 'field_type',
                isRequired: 'is_required',
                isHidden: 'is_hidden',
                isReadOnly: 'is_read_only',
                sortOrder: 'sort_order',
                placeholder: 'placeholder',
                defaultValue: 'default_value',
                lookupType: 'lookup_type',
                subFieldIds: 'sub_field_ids'
            };

            // Process regular fields
            for (const [key, value] of Object.entries(updateData)) {
                if (fieldMapping[key] && value !== undefined) {
                    updateFields.push(`${fieldMapping[key]} = $${paramCount}`);
                    queryParams.push(value);
                    paramCount++;
                }
            }

            // Handle JSON fields separately
            if (updateData.options !== undefined) {
                updateFields.push(`options = $${paramCount}`);
                queryParams.push(updateData.options ? JSON.stringify(updateData.options) : null);
                paramCount++;
            }

            if (updateData.validationRules !== undefined) {
                updateFields.push(`validation_rules = $${paramCount}`);
                queryParams.push(updateData.validationRules ? JSON.stringify(updateData.validationRules) : null);
                paramCount++;
            }

            if (updateData.subFieldIds !== undefined) {
                updateFields.push(`sub_field_ids = $${paramCount}`);
                queryParams.push(updateData.subFieldIds && Array.isArray(updateData.subFieldIds) ? JSON.stringify(updateData.subFieldIds) : null);
                paramCount++;
            }

            // Always update the updated_by and updated_at fields
            updateFields.push(`updated_by = $${paramCount}`);
            queryParams.push(userId);
            paramCount++;

            updateFields.push(`updated_at = NOW()`);

            // If no fields to update (only updated_by and updated_at), just return current data
            if (updateFields.length === 2) {
                await client.query('ROLLBACK');
                return await this.getById(id);
            }

            // Build and execute the update query
            const updateQuery = `
                UPDATE custom_field_definitions 
                SET ${updateFields.join(', ')}
                WHERE id = $${paramCount}
                RETURNING *
            `;

            queryParams.push(id);
            
            console.log('Update query:', updateQuery);
            console.log('Query params:', queryParams);

            if (updateData.fieldLabel !== undefined) {
                const newL = updateData.fieldLabel;
                const oldL = String(oldValues.field_label || '').trim();
                if (oldL !== newL) {
                    await this.batchRenameCustomFieldJsonKeys(
                        client,
                        oldValues.entity_type,
                        oldL,
                        newL
                    );
                }
            }

            const result = await client.query(updateQuery, queryParams);
            
            if (result.rows.length === 0) {
                throw new Error('Custom field definition not found');
            }

            const newValues = result.rows[0];

            // Keep sequence contiguous when sort_order changes manually
            if (updateData.sortOrder !== undefined) {
                await this.normalizeSortOrderForEntity(client, oldValues.entity_type);
            }

            const updatedFieldResult = await client.query(
                'SELECT * FROM custom_field_definitions WHERE id = $1',
                [id]
            );
            const updatedField = updatedFieldResult.rows[0];

            // Determine what fields changed for history tracking
            const changedFields = [];
            
            // Check regular fields
            for (const [key, dbKey] of Object.entries(fieldMapping)) {
                if (updateData[key] !== undefined) {
                    const oldValue = oldValues[dbKey];
                    const newValue = updatedField[dbKey];
                    
                    // Handle different data types for comparison
                    if (typeof oldValue === 'boolean' && typeof newValue === 'boolean') {
                        if (oldValue !== newValue) {
                            changedFields.push(dbKey);
                        }
                    } else if (oldValue !== newValue) {
                        changedFields.push(dbKey);
                    }
                }
            }

            // Check JSON fields
            if (updateData.options !== undefined) {
                const oldOptions = oldValues.options ? JSON.stringify(oldValues.options) : null;
                const newOptions = updatedField.options ? JSON.stringify(updatedField.options) : null;
                if (oldOptions !== newOptions) {
                    changedFields.push('options');
                }
            }

            if (updateData.validationRules !== undefined) {
                const oldRules = oldValues.validation_rules ? JSON.stringify(oldValues.validation_rules) : null;
                const newRules = updatedField.validation_rules ? JSON.stringify(updatedField.validation_rules) : null;
                if (oldRules !== newRules) {
                    changedFields.push('validation_rules');
                }
            }

            // Add history entry for the update (only if there were actual changes)
            if (changedFields.length > 0) {
                await this.addHistoryEntry(client, id, 'UPDATE', oldValues, updatedField, userId, changedFields);
            }

            await client.query('COMMIT');
            if (updateData.fieldLabel !== undefined) {
                this.clearFieldLabelCacheForField(updatedField.entity_type, updatedField.field_name);
            }
            return updatedField;

        } catch (error) {
            await client.query('ROLLBACK');
            console.error('Error in custom field update:', error);
            throw error;
        } finally {
            client.release();
        }
    }

    // Delete a custom field definition
    async delete(id, userId) {
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');

            // Get the field data before deletion for history
            const fieldQuery = 'SELECT * FROM custom_field_definitions WHERE id = $1';
            const fieldResult = await client.query(fieldQuery, [id]);

            if (fieldResult.rows.length === 0) {
                throw new Error('Custom field definition not found');
            }

            const fieldData = fieldResult.rows[0];

            // Add history entry for deletion
            await this.addHistoryEntry(client, id, 'DELETE', fieldData, null, userId);

            // Delete the field
            const deleteQuery = 'DELETE FROM custom_field_definitions WHERE id = $1 RETURNING *';
            const result = await client.query(deleteQuery, [id]);
            await this.normalizeSortOrderForEntity(client, fieldData.entity_type);

            await client.query('COMMIT');
            return result.rows[0];
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    // Get a custom field definition by ID
    async getById(id) {
        const client = await this.pool.connect();
        try {
            const query = `
                SELECT cfd.*, 
                       u.name as created_by_name,
                       u2.name as updated_by_name
                FROM custom_field_definitions cfd
                LEFT JOIN users u ON cfd.created_by = u.id
                LEFT JOIN users u2 ON cfd.updated_by = u2.id
                WHERE cfd.id = $1
            `;

            const result = await client.query(query, [id]);
            return result.rows[0] || null;
        } catch (error) {
            throw error;
        } finally {
            client.release();
        }
    }

    // Get history for a custom field definition
    async getHistory(fieldDefinitionId) {
        const client = await this.pool.connect();
        try {
            const query = `
                SELECT h.*, u.name as performed_by_name
                FROM custom_field_definition_history h
                LEFT JOIN users u ON h.performed_by = u.id
                WHERE h.field_definition_id = $1
                ORDER BY h.performed_at DESC
            `;

            const result = await client.query(query, [fieldDefinitionId]);
            return result.rows;
        } catch (error) {
            throw error;
        } finally {
            client.release();
        }
    }

    // Helper method to add history entries
    async addHistoryEntry(client, fieldDefinitionId, action, oldValues, newValues, userId, changedFields = []) {
        const historyQuery = `
            INSERT INTO custom_field_definition_history (
                field_definition_id, action, old_values, new_values, 
                changed_fields, performed_by
            )
            VALUES ($1, $2, $3, $4, $5, $6)
        `;

        const historyValues = [
            fieldDefinitionId,
            action,
            oldValues ? JSON.stringify(oldValues) : null,
            newValues ? JSON.stringify(newValues) : null,
            changedFields,
            userId
        ];

        await client.query(historyQuery, historyValues);
    }

    async normalizeSortOrderForEntity(client, entityType) {
        const result = await client.query(
            `SELECT id, sort_order
             FROM custom_field_definitions
             WHERE entity_type = $1
             ORDER BY sort_order ASC, created_at ASC, id ASC`,
            [entityType]
        );

        const updates = [];
        for (let index = 0; index < result.rows.length; index++) {
            const row = result.rows[index];
            const normalizedSortOrder = index + 1;
            if (Number(row.sort_order) !== normalizedSortOrder) {
                updates.push({ id: row.id, sortOrder: normalizedSortOrder });
            }
        }

        if (updates.length === 0) {
            return updates;
        }

        const values = [];
        const cases = updates.map((item, index) => {
            const idParam = index * 2 + 1;
            const sortParam = index * 2 + 2;
            values.push(item.id, item.sortOrder);
            return `WHEN id = $${idParam} THEN $${sortParam}`;
        }).join(' ');

        const idParams = updates.map((_, index) => `$${index * 2 + 1}`).join(', ');
        await client.query(
            `UPDATE custom_field_definitions
             SET sort_order = CASE ${cases} ELSE sort_order END
             WHERE id IN (${idParams})`,
            values
        );

        return updates;
    }

    async reorderByEntityType(entityType, items, userId) {
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');

            const existingResult = await client.query(
                `SELECT id, sort_order
                 FROM custom_field_definitions
                 WHERE entity_type = $1
                 ORDER BY sort_order ASC, created_at ASC, id ASC
                 FOR UPDATE`,
                [entityType]
            );

            const existingRows = existingResult.rows;
            const existingIdSet = new Set(existingRows.map((row) => Number(row.id)));
            const requestedIdSet = new Set(items.map((item) => Number(item.id)));

            if (existingIdSet.size !== requestedIdSet.size) {
                throw new Error('Reorder payload must include all fields for the entity type');
            }

            for (const existingId of existingIdSet) {
                if (!requestedIdSet.has(existingId)) {
                    throw new Error('Reorder payload contains invalid or missing field IDs');
                }
            }

            const requestedOrders = items.map((item) => Number(item.sort_order));
            const uniqueOrders = new Set(requestedOrders);
            if (uniqueOrders.size !== requestedOrders.length) {
                throw new Error('sort_order values must be unique');
            }
            const sortedOrders = [...uniqueOrders].sort((a, b) => a - b);
            for (let i = 0; i < sortedOrders.length; i++) {
                if (sortedOrders[i] !== i + 1) {
                    throw new Error('sort_order values must be a continuous sequence starting at 1');
                }
            }

            const existingById = new Map(existingRows.map((row) => [Number(row.id), row]));
            const changedRows = items.filter((item) => {
                const current = existingById.get(Number(item.id));
                return current && Number(current.sort_order) !== Number(item.sort_order);
            });

            if (changedRows.length > 0) {
                const values = [];
                const cases = changedRows.map((item, index) => {
                    const idParam = index * 2 + 1;
                    const sortParam = index * 2 + 2;
                    values.push(Number(item.id), Number(item.sort_order));
                    return `WHEN id = $${idParam} THEN $${sortParam}`;
                }).join(' ');
                const idParams = changedRows.map((_, index) => `$${index * 2 + 1}`).join(', ');

                await client.query(
                    `UPDATE custom_field_definitions
                     SET sort_order = CASE ${cases} ELSE sort_order END,
                         updated_by = $${values.length + 1},
                         updated_at = NOW()
                     WHERE id IN (${idParams})
                       AND sort_order <> CASE ${cases} ELSE sort_order END`,
                    [...values, userId]
                );

                for (const item of changedRows) {
                    const oldRow = existingById.get(Number(item.id));
                    const newValues = { ...oldRow, sort_order: Number(item.sort_order), updated_by: userId };
                    await this.addHistoryEntry(
                        client,
                        Number(item.id),
                        'UPDATE',
                        oldRow,
                        newValues,
                        userId,
                        ['sort_order']
                    );
                }
            }

            await this.normalizeSortOrderForEntity(client, entityType);

            const updatedRows = await client.query(
                `SELECT cfd.*,
                        u.name as created_by_name,
                        u2.name as updated_by_name
                 FROM custom_field_definitions cfd
                 LEFT JOIN users u ON cfd.created_by = u.id
                 LEFT JOIN users u2 ON cfd.updated_by = u2.id
                 WHERE cfd.entity_type = $1
                 ORDER BY cfd.sort_order ASC, cfd.created_at ASC`,
                [entityType]
            );

            await client.query('COMMIT');
            return updatedRows.rows;
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }

    /**
     * @param {string} entityType — e.g. "jobs"
     * @param {string} fieldName — stable internal name, e.g. "Field_60"
     * @returns {Promise<string|null>} field_label or null if not found
     */
    async getFieldLabelByFieldName(entityType, fieldName) {
        const key = fieldLabelCacheKey(entityType, fieldName);
        const now = Date.now();
        const hit = fieldLabelCache.get(key);
        if (hit && hit.expires > now) {
            return hit.value;
        }

        let pending = fieldLabelInflight.get(key);
        if (!pending) {
            pending = (async () => {
                let client;
                try {
                    client = await this.pool.connect();
                    const result = await client.query(
                        `SELECT field_label
                         FROM custom_field_definitions
                         WHERE entity_type = $1 AND field_name = $2
                         LIMIT 1`,
                        [entityType, fieldName]
                    );
                    const raw = result.rows[0]?.field_label;
                    const value =
                        raw != null && String(raw).trim() !== '' ? String(raw) : null;
                    fieldLabelCache.set(key, {
                        value,
                        expires: Date.now() + FIELD_LABEL_CACHE_TTL_MS
                    });
                    return value;
                } finally {
                    if (client) client.release();
                    fieldLabelInflight.delete(key);
                }
            })();
            fieldLabelInflight.set(key, pending);
        }
        return pending;
    }

}

module.exports = CustomFieldDefinition;