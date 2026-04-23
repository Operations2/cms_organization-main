const CustomFieldDefinition = require('../models/customFieldDefinition');

const LABEL_UNIQUENESS_CACHE_TTL_MS = 2 * 60 * 1000;
const labelUniquenessCache = new Map();

function invalidateLabelUniquenessCacheForEntity(entityType) {
    const et = String(entityType || '').trim();
    if (!et) return;
    const prefix = `${et}\0`;
    for (const k of labelUniquenessCache.keys()) {
        if (k.startsWith(prefix)) {
            labelUniquenessCache.delete(k);
        }
    }
}

class CustomFieldController {
    constructor(pool) {
        this.customFieldModel = new CustomFieldDefinition(pool);
        this.create = this.create.bind(this);
        this.getByEntityType = this.getByEntityType.bind(this);
        this.update = this.update.bind(this);
        this.delete = this.delete.bind(this);
        this.getById = this.getById.bind(this);
        this.getHistory = this.getHistory.bind(this);
        this.reorderByEntityType = this.reorderByEntityType.bind(this);
        this.getFieldLabelByFieldName = this.getFieldLabelByFieldName.bind(this);
        this.checkLabelUnique = this.checkLabelUnique.bind(this);
    }

    // Initialize database tables
    async initTables() {
        try {
            await this.customFieldModel.initTable();
            console.log('✅ Custom field tables initialized successfully');
        } catch (error) {
            console.error('❌ Error initializing custom field tables:', error);
            throw error;
        }
    }

    // Create a new custom field definition
    async create(req, res) {
        try {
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
                subFieldIds
            } = req.body;

            console.log("Create custom field request:", req.body);

            // Validation
            if (!entityType || !fieldName || !fieldLabel) {
                return res.status(400).json({
                    success: false,
                    message: 'Entity type, field name, and field label are required'
                });
            }
            if (!String(fieldLabel).trim()) {
                return res.status(400).json({
                    success: false,
                    message: 'Field label must be a non-empty string'
                });
            }

            // Validate field name format (no spaces, special characters)
            if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(fieldName)) {
                return res.status(400).json({
                    success: false,
                    message: 'Field name must start with a letter and contain only letters, numbers, and underscores'
                });
            }

            // Validate field type
            const validFieldTypes = ['text', 'email', 'phone', 'number', 'currency', 'percentage', 'date', 'datetime', 'textarea', 'select', 'checkbox', 'radio', 'url', 'file', 'lookup', 'multiselect_lookup', 'multiselect', 'multicheckbox', 'composite', 'link'];
            console.log('Validating field type:', fieldType, 'against valid types:', validFieldTypes);
            if (fieldType && !validFieldTypes.includes(fieldType)) {
                console.error('Field type validation failed:', fieldType, 'not in', validFieldTypes);
                return res.status(400).json({
                    success: false,
                    message: `Invalid field type. Must be one of: ${validFieldTypes.join(', ')}`
                });
            }

            // Read-only: when true, required is auto-disabled
            const effectiveRequired = isReadOnly ? false : Boolean(isRequired);
            const finalIsHidden = Boolean(isHidden);
            if (effectiveRequired === true && finalIsHidden === true) {
                return res.status(400).json({
                    success: false,
                    message: 'A field cannot be both Hidden and Required. Fields must be either visible (not hidden) to be required, or hidden (not required).'
                });
            }

            // Get user ID from auth middleware
            const userId = req.user.id;

            const fieldData = {
                entityType,
                fieldName,
                fieldLabel: String(fieldLabel).trim(),
                fieldType: fieldType || 'text',
                isRequired: effectiveRequired,
                isHidden: finalIsHidden,
                isReadOnly: Boolean(isReadOnly),
                sortOrder: sortOrder || 0,
                options,
                placeholder,
                defaultValue,
                validationRules,
                lookupType,
                subFieldIds: Array.isArray(subFieldIds) ? subFieldIds : null,
                userId
            };

            const customField = await this.customFieldModel.create(fieldData);

            invalidateLabelUniquenessCacheForEntity(entityType);

            res.status(201).json({
                success: true,
                message: 'Custom field created successfully',
                customField
            });
        } catch (error) {
            console.error('Error creating custom field:', error);
            if (error.code === 'DUPLICATE_FIELD_LABEL') {
                return res.status(409).json({
                    success: false,
                    message: error.message || 'This field label is already used in this module',
                    conflictingFieldName: error.conflictingFieldName
                });
            }
            if (error.message === 'Maximum limit reached: You can only add up to 500 fields per section.') {
                return res.status(400).json({
                    success: false,
                    message: error.message
                });
            }

            // Handle unique constraint violation
            if (error.code === '23505') {
                return res.status(409).json({
                    success: false,
                    message: 'A field with this name already exists for this entity type'
                });
            }

            res.status(500).json({
                success: false,
                message: 'An error occurred while creating the custom field',
                error: process.env.NODE_ENV === 'production' ? undefined : error.message
            });
        }
    }

    /**
     * GET /api/custom-fields/field-label?entity_type=jobs&field_name=Field_60
     */
    async getFieldLabelByFieldName(req, res) {
        try {
            const entityType = req.query.entity_type ?? req.query.entityType;
            const fieldName = req.query.field_name ?? req.query.fieldName;

            if (!entityType || !fieldName) {
                return res.status(400).json({
                    success: false,
                    message: 'entity_type and field_name query parameters are required'
                });
            }

            const et = String(entityType).trim();
            const fn = String(fieldName).trim();

            if (!/^[a-zA-Z0-9_-]+$/.test(et)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid entity_type'
                });
            }
            if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(fn)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid field_name'
                });
            }

            const fieldLabel = await this.customFieldModel.getFieldLabelByFieldName(et, fn);

            if (fieldLabel === null) {
                return res.status(404).json({
                    success: false,
                    message: 'Custom field definition not found'
                });
            }

            res.set('Cache-Control', 'private, max-age=120');
            return res.status(200).json({
                success: true,
                entity_type: et,
                field_name: fn,
                field_label: fieldLabel
            });
        } catch (error) {
            console.error('Error resolving custom field label:', error);
            return res.status(500).json({
                success: false,
                message: 'An error occurred while resolving the field label',
                error: process.env.NODE_ENV === 'production' ? undefined : error.message
            });
        }
    }

    /**
     * GET /api/custom-fields/check-label-unique?entity_type=organizations&field_label=Status&exclude_id=12
     * Cached server-side and Cache-Control for ~2 minutes.
     */
    async checkLabelUnique(req, res) {
        try {
            const entityType = req.query.entity_type ?? req.query.entityType;
            const rawLabel = req.query.field_label ?? req.query.fieldLabel;
            const excludeRaw = req.query.exclude_id ?? req.query.excludeId;

            if (!entityType || rawLabel === undefined || rawLabel === null) {
                return res.status(400).json({
                    success: false,
                    message: 'entity_type and field_label query parameters are required'
                });
            }

            const et = String(entityType).trim();
            const labelTrim = String(rawLabel).trim();

            if (!/^[a-zA-Z0-9_-]+$/.test(et)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid entity_type'
                });
            }

            let excludeId = null;
            if (excludeRaw !== undefined && excludeRaw !== null && String(excludeRaw).trim() !== '') {
                const n = parseInt(String(excludeRaw), 10);
                if (Number.isNaN(n) || n <= 0) {
                    return res.status(400).json({
                        success: false,
                        message: 'exclude_id must be a positive integer when provided'
                    });
                }
                excludeId = n;
            }

            if (!labelTrim) {
                res.set('Cache-Control', 'private, max-age=120');
                return res.status(200).json({
                    success: true,
                    unique: true,
                    empty: true
                });
            }

            const cacheKey = `${et}\0${labelTrim.toLowerCase()}\0${excludeId ?? ''}`;
            const now = Date.now();
            const hit = labelUniquenessCache.get(cacheKey);
            if (hit && hit.expires > now) {
                res.set('Cache-Control', 'private, max-age=120');
                return res.status(200).json(hit.body);
            }

            const conflict = await this.customFieldModel.getConflictingFieldLabelForCheck(
                et,
                labelTrim,
                excludeId
            );

            const body = {
                success: true,
                unique: !conflict,
                ...(conflict
                    ? {
                          conflicting_field_name: conflict.field_name,
                          conflicting_id: conflict.id
                      }
                    : {})
            };

            labelUniquenessCache.set(cacheKey, {
                expires: now + LABEL_UNIQUENESS_CACHE_TTL_MS,
                body
            });

            res.set('Cache-Control', 'private, max-age=120');
            return res.status(200).json(body);
        } catch (error) {
            console.error('Error checking field label uniqueness:', error);
            return res.status(500).json({
                success: false,
                message: 'An error occurred while checking field label uniqueness',
                error: process.env.NODE_ENV === 'production' ? undefined : error.message
            });
        }
    }

    // Get all custom fields for an entity type
    async getByEntityType(req, res) {
        try {
            const { entityType } = req.params;

            console.log(`Getting custom fields for entity type: ${entityType}`);

            if (!entityType) {
                return res.status(400).json({
                    success: false,
                    message: 'Entity type is required'
                });
            }

            const customFields = await this.customFieldModel.getByEntityType(entityType);

            res.status(200).json({
                success: true,
                count: customFields.length,
                customFields
            });
        } catch (error) {
            console.error('Error getting custom fields:', error);
            res.status(500).json({
                success: false,
                message: 'An error occurred while retrieving custom fields',
                error: process.env.NODE_ENV === 'production' ? undefined : error.message
            });
        }
    }

    // Get custom field by ID
    async getById(req, res) {
        try {
            const { id } = req.params;

            if (!id || isNaN(parseInt(id))) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid custom field ID'
                });
            }

            const customField = await this.customFieldModel.getById(id);

            if (!customField) {
                return res.status(404).json({
                    success: false,
                    message: 'Custom field not found'
                });
            }

            res.status(200).json({
                success: true,
                customField
            });
        } catch (error) {
            console.error('Error getting custom field:', error);
            res.status(500).json({
                success: false,
                message: 'An error occurred while retrieving the custom field',
                error: process.env.NODE_ENV === 'production' ? undefined : error.message
            });
        }
    }

    // Update a custom field definition
    async update(req, res) {
        try {
            const { id } = req.params;
            const updateData = req.body;


            // 1. Validate ID parameter
            if (!id || !Number.isInteger(Number(id)) || Number(id) <= 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid custom field ID. ID must be a positive integer.'
                });
            }

            // 2. Validate request body
            if (!updateData || Object.keys(updateData).length === 0) {
                return res.status(400).json({
                    success: false,
                    message: 'No update data provided'
                });
            }

            // 3. Validate field name format if it's being updated
            if (updateData.fieldName !== undefined) {
                if (!updateData.fieldName || typeof updateData.fieldName !== 'string') {
                    return res.status(400).json({
                        success: false,
                        message: 'Field name must be a non-empty string'
                    });
                }
                if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(updateData.fieldName)) {
                    return res.status(400).json({
                        success: false,
                        message: 'Field name must start with a letter and contain only letters, numbers, and underscores'
                    });
                }
            }

            // 4. Validate field label if it's being updated
            if (updateData.fieldLabel !== undefined) {
                if (!updateData.fieldLabel || typeof updateData.fieldLabel !== 'string' || updateData.fieldLabel.trim().length === 0) {
                    return res.status(400).json({
                        success: false,
                        message: 'Field label must be a non-empty string'
                    });
                }
            }

            // 5. Validate field type if it's being updated
            const validFieldTypes = ['text', 'email', 'phone', 'number', 'currency', 'percentage', 'date', 'datetime', 'textarea', 'select', 'checkbox', 'radio', 'url', 'file', 'lookup', 'multiselect_lookup', 'multiselect', 'multicheckbox', 'composite', 'link'];
            if (updateData.fieldType !== undefined) {
                console.log('Validating field type update:', updateData.fieldType, 'against valid types:', validFieldTypes);
                if (!validFieldTypes.includes(updateData.fieldType)) {
                    console.error('Field type validation failed:', updateData.fieldType, 'not in', validFieldTypes);
                    return res.status(400).json({
                        success: false,
                        message: `Invalid field type. Must be one of: ${validFieldTypes.join(', ')}`
                    });
                }
            }

            // 6. Validate sort order if it's being updated
            if (updateData.sortOrder !== undefined) {
                if (!Number.isInteger(Number(updateData.sortOrder)) || Number(updateData.sortOrder) < 0) {
                    return res.status(400).json({
                        success: false,
                        message: 'Sort order must be a non-negative integer'
                    });
                }
            }

            // 7. Validate options for select/radio fields
            if (updateData.options !== undefined && updateData.options !== null) {
                if (!Array.isArray(updateData.options)) {
                    return res.status(400).json({
                        success: false,
                        message: 'Options must be an array'
                    });
                }
                if (updateData.options.some(option => typeof option !== 'string' || option.trim().length === 0)) {
                    return res.status(400).json({
                        success: false,
                        message: 'All options must be non-empty strings'
                    });
                }
            }

            // 8. Sanitize and convert boolean values properly
            const sanitizedData = { ...updateData };
            
            if (sanitizedData.isRequired !== undefined) {
                sanitizedData.isRequired = Boolean(sanitizedData.isRequired);
            }
            if (sanitizedData.isHidden !== undefined) {
                sanitizedData.isHidden = Boolean(sanitizedData.isHidden);
            }

            // When read-only is set to true, force required to false
            if (sanitizedData.isReadOnly === true) {
                sanitizedData.isRequired = false;
            }

            // 8a. Validate Hidden & Required mutual exclusivity
            const currentField = await this.customFieldModel.getById(id);
            if (!currentField) {
                return res.status(404).json({
                    success: false,
                    message: 'Custom field not found'
                });
            }

            const finalIsRequired = sanitizedData.isRequired !== undefined 
                ? sanitizedData.isRequired 
                : currentField.is_required;
            const finalIsHidden = sanitizedData.isHidden !== undefined 
                ? sanitizedData.isHidden 
                : currentField.is_hidden;

            if (finalIsRequired === true && finalIsHidden === true) {
                return res.status(400).json({
                    success: false,
                    message: 'A field cannot be both Hidden and Required. Fields must be either visible (not hidden) to be required, or hidden (not required).'
                });
            }

            if (sanitizedData.isRequired !== undefined && sanitizedData.isRequired === true) {
                sanitizedData.isHidden = false;
            } else if (sanitizedData.isHidden !== undefined && sanitizedData.isHidden === true) {
                sanitizedData.isRequired = false;
            }

            if (sanitizedData.subFieldIds !== undefined) {
                sanitizedData.subFieldIds = Array.isArray(sanitizedData.subFieldIds) ? sanitizedData.subFieldIds : null;
            }

            // 9. Sanitize string fields
            if (sanitizedData.fieldLabel !== undefined) {
                sanitizedData.fieldLabel = sanitizedData.fieldLabel.trim();
            }
            if (sanitizedData.placeholder !== undefined && sanitizedData.placeholder !== null) {
                sanitizedData.placeholder = sanitizedData.placeholder.trim() || null;
            }
            if (sanitizedData.defaultValue !== undefined && sanitizedData.defaultValue !== null) {
                sanitizedData.defaultValue = sanitizedData.defaultValue.trim() || null;
            }

            // 10. Get user ID from auth middleware
            const userId = req.user?.id;
            if (!userId) {
                return res.status(401).json({
                    success: false,
                    message: 'User authentication required'
                });
            }

            // 11. Perform the update
            console.log("Sanitized data:", sanitizedData);
            const customField = await this.customFieldModel.update(id, sanitizedData, userId);

            if (!customField) {
                return res.status(404).json({
                    success: false,
                    message: 'Custom field not found'
                });
            }

            invalidateLabelUniquenessCacheForEntity(customField.entity_type);

            res.status(200).json({
                success: true,
                message: 'Custom field updated successfully',
                customField
            });

        } catch (error) {
            console.error('Error updating custom field:', error);

            if (error.code === 'DUPLICATE_FIELD_LABEL') {
                return res.status(409).json({
                    success: false,
                    message: error.message || 'This field label is already used in this module',
                    conflictingFieldName: error.conflictingFieldName
                });
            }

            // Handle specific database errors
            if (error.code === '23505') {
                return res.status(409).json({
                    success: false,
                    message: 'A field with this name already exists for this entity type'
                });
            }

            if (error.code === '23503') {
                return res.status(400).json({
                    success: false,
                    message: 'Referenced user or entity does not exist'
                });
            }

            if (error.code === '23514') {
                return res.status(400).json({
                    success: false,
                    message: 'Data validation constraint violation'
                });
            }

            // Handle custom field not found error from model
            if (error.message === 'Custom field definition not found') {
                return res.status(404).json({
                    success: false,
                    message: 'Custom field not found'
                });
            }

            // Generic error response
            res.status(500).json({
                success: false,
                message: 'An error occurred while updating the custom field',
                error: process.env.NODE_ENV === 'development' ? error.message : undefined
            });
        }
    }

    // Delete a custom field definition
    async delete(req, res) {
        try {
            const { id } = req.params;

            console.log(`Delete request for custom field ${id}`);

            if (!id || isNaN(parseInt(id))) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid custom field ID'
                });
            }

            // Get user ID from auth middleware
            const userId = req.user.id;

            const customField = await this.customFieldModel.delete(id, userId);

            if (!customField) {
                return res.status(404).json({
                    success: false,
                    message: 'Custom field not found'
                });
            }

            invalidateLabelUniquenessCacheForEntity(customField.entity_type);

            res.status(200).json({
                success: true,
                message: 'Custom field deleted successfully'
            });
        } catch (error) {
            console.error('Error deleting custom field:', error);
            res.status(500).json({
                success: false,
                message: 'An error occurred while deleting the custom field',
                error: process.env.NODE_ENV === 'production' ? undefined : error.message
            });
        }
    }

    // Get history for a custom field definition
    async getHistory(req, res) {
        try {
            const { id } = req.params;

            console.log(`Get history request for custom field ${id}`);

            if (!id || isNaN(parseInt(id))) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid custom field ID'
                });
            }

            const history = await this.customFieldModel.getHistory(id);

            res.status(200).json({
                success: true,
                count: history.length,
                history
            });
        } catch (error) {
            console.error('Error getting custom field history:', error);
            res.status(500).json({
                success: false,
                message: 'An error occurred while retrieving the custom field history',
                error: process.env.NODE_ENV === 'production' ? undefined : error.message
            });
        }
    }

    async reorderByEntityType(req, res) {
        try {
            const { entityType } = req.params;
            const { items } = req.body || {};
            const userId = req.user?.id;

            if (!entityType || typeof entityType !== 'string') {
                return res.status(400).json({
                    success: false,
                    message: 'Entity type is required'
                });
            }

            if (!userId) {
                return res.status(401).json({
                    success: false,
                    message: 'User authentication required'
                });
            }

            if (!Array.isArray(items) || items.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Reorder payload must contain a non-empty items array'
                });
            }

            for (const item of items) {
                if (!item || !Number.isInteger(Number(item.id)) || Number(item.id) <= 0) {
                    return res.status(400).json({
                        success: false,
                        message: 'Each reorder item must include a valid numeric id'
                    });
                }
                if (!Number.isInteger(Number(item.sort_order)) || Number(item.sort_order) <= 0) {
                    return res.status(400).json({
                        success: false,
                        message: 'Each reorder item must include a positive integer sort_order'
                    });
                }
            }

            const customFields = await this.customFieldModel.reorderByEntityType(
                entityType,
                items.map((item) => ({
                    id: Number(item.id),
                    sort_order: Number(item.sort_order)
                })),
                Number(userId)
            );

            return res.status(200).json({
                success: true,
                message: 'Field order updated successfully',
                count: customFields.length,
                customFields
            });
        } catch (error) {
            console.error('Error reordering custom fields:', error);
            const validationMessages = [
                'Reorder payload must include all fields for the entity type',
                'Reorder payload contains invalid or missing field IDs',
                'sort_order values must be unique',
                'sort_order values must be a continuous sequence starting at 1'
            ];
            if (validationMessages.includes(error.message)) {
                return res.status(400).json({
                    success: false,
                    message: error.message
                });
            }
            return res.status(500).json({
                success: false,
                message: error.message || 'An error occurred while reordering custom fields'
            });
        }
    }
}

module.exports = CustomFieldController;