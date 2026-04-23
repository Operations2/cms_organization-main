-- =============================================================================
-- Reusable Business Record Number System
-- Rules: id remains Primary Key; record_number is display-only and reusable
--        after HARD delete. All operations use id.
-- =============================================================================

-- 1) Reusable numbers pool (per module)
CREATE TABLE IF NOT EXISTS reusable_numbers (
    module_type VARCHAR(50) NOT NULL,
    number INTEGER NOT NULL,
    PRIMARY KEY (module_type, number)
);

-- 2) Module configuration (prefix for display: prefix || '-' || record_number)
CREATE TABLE IF NOT EXISTS modules (
    name VARCHAR(50) PRIMARY KEY,
    prefix VARCHAR(10) NOT NULL UNIQUE
);

INSERT INTO modules (name, prefix) VALUES
    ('task', 'T'),
    ('job', 'J'),
    ('organization', 'O'),
    ('hiring_manager', 'HM'),
    ('lead', 'L'),
    ('placement', 'P'),
    ('job_seeker', 'JS')
ON CONFLICT (name) DO NOTHING;

-- 3) Sequences for new numbers when pool is empty (one per module)
CREATE SEQUENCE IF NOT EXISTS task_record_number_seq START 1;
CREATE SEQUENCE IF NOT EXISTS job_record_number_seq START 1;
CREATE SEQUENCE IF NOT EXISTS organization_record_number_seq START 1;
CREATE SEQUENCE IF NOT EXISTS hiring_manager_record_number_seq START 1;
CREATE SEQUENCE IF NOT EXISTS lead_record_number_seq START 1;
CREATE SEQUENCE IF NOT EXISTS placement_record_number_seq START 1;
CREATE SEQUENCE IF NOT EXISTS job_seeker_record_number_seq START 1;

-- 4) Allocation function: reuse smallest from pool or nextval(sequence)
--    Caller must run this inside a transaction; FOR UPDATE ensures concurrency safety.
--    Now validates that the returned number does NOT already exist in the target table.
CREATE OR REPLACE FUNCTION allocate_record_number(p_module_type TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_number INTEGER;
    v_seq_name TEXT;
    v_table_name TEXT;
    v_exists BOOLEAN;
BEGIN
    -- Map module type to its table name for conflict checking
    v_table_name := CASE p_module_type
        WHEN 'task' THEN 'tasks'
        WHEN 'job' THEN 'jobs'
        WHEN 'organization' THEN 'organizations'
        WHEN 'hiring_manager' THEN 'hiring_managers'
        WHEN 'lead' THEN 'leads'
        WHEN 'placement' THEN 'placements'
        WHEN 'job_seeker' THEN 'job_seekers'
        ELSE NULL
    END;

    -- Try reusable pool first (smallest number), with conflict validation
    LOOP
        SELECT number INTO v_number
        FROM reusable_numbers
        WHERE module_type = p_module_type
        ORDER BY number ASC
        LIMIT 1
        FOR UPDATE;

        EXIT WHEN NOT FOUND;

        -- Remove from pool regardless (it's consumed or stale)
        DELETE FROM reusable_numbers
        WHERE module_type = p_module_type AND number = v_number;

        -- Verify the number doesn't already exist in the target table
        IF v_table_name IS NOT NULL THEN
            EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I WHERE record_number = $1)', v_table_name)
            INTO v_exists USING v_number;

            IF NOT v_exists THEN
                RETURN v_number; -- Safe to use
            END IF;
            -- Number already exists in table — stale entry, try next
        ELSE
            RETURN v_number; -- No table to check, trust the pool
        END IF;
    END LOOP;

    -- Reusable pool exhausted; fall back to sequence with conflict checking
    v_seq_name := p_module_type || '_record_number_seq';

    LOOP
        EXECUTE format('SELECT nextval(%L)', v_seq_name) INTO v_number;

        -- Verify the sequence number doesn't conflict
        IF v_table_name IS NOT NULL THEN
            EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I WHERE record_number = $1)', v_table_name)
            INTO v_exists USING v_number;

            EXIT WHEN NOT v_exists; -- Found a safe number
        ELSE
            EXIT; -- No table to check, use the number
        END IF;
    END LOOP;

    RETURN v_number;
END;
$$;


-- 5) Add record_number to module tables (additive; safe for existing DBs)
--    Steps: add column (nullable first), backfill, set NOT NULL, add UNIQUE, set sequence start.

-- ----- tasks (only if table exists) -----
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'tasks')
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'tasks' AND column_name = 'record_number')
    THEN
        ALTER TABLE tasks ADD COLUMN record_number INTEGER;
        -- Backfill existing rows with unique integers
        WITH ordered AS (
            SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn
            FROM tasks
        )
        UPDATE tasks t
        SET record_number = ordered.rn
        FROM ordered
        WHERE t.id = ordered.id;
        ALTER TABLE tasks ALTER COLUMN record_number SET NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_record_number ON tasks (record_number);
        -- Set sequence to max+1 so new allocations don't clash
        PERFORM setval('task_record_number_seq', (SELECT COALESCE(MAX(record_number), 0) + 1 FROM tasks));
    END IF;
END $$;

-- ----- jobs (only if table exists) -----
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'jobs')
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'jobs' AND column_name = 'record_number')
    THEN
        ALTER TABLE jobs ADD COLUMN record_number INTEGER;
        WITH ordered AS (
            SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn
            FROM jobs
        )
        UPDATE jobs j
        SET record_number = ordered.rn
        FROM ordered
        WHERE j.id = ordered.id;
        ALTER TABLE jobs ALTER COLUMN record_number SET NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_record_number ON jobs (record_number);
        PERFORM setval('job_record_number_seq', (SELECT COALESCE(MAX(record_number), 0) + 1 FROM jobs));
    END IF;
END $$;

-- ----- organizations (only if table exists) -----
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'organizations')
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'record_number')
    THEN
        ALTER TABLE organizations ADD COLUMN record_number INTEGER;
        WITH ordered AS (
            SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn
            FROM organizations
        )
        UPDATE organizations o
        SET record_number = ordered.rn
        FROM ordered
        WHERE o.id = ordered.id;
        ALTER TABLE organizations ALTER COLUMN record_number SET NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_organizations_record_number ON organizations (record_number);
        PERFORM setval('organization_record_number_seq', (SELECT COALESCE(MAX(record_number), 0) + 1 FROM organizations));
    END IF;
END $$;

-- ----- hiring_managers (only if table exists) -----
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'hiring_managers')
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'hiring_managers' AND column_name = 'record_number')
    THEN
        ALTER TABLE hiring_managers ADD COLUMN record_number INTEGER;
        WITH ordered AS (
            SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn
            FROM hiring_managers
        )
        UPDATE hiring_managers hm
        SET record_number = ordered.rn
        FROM ordered
        WHERE hm.id = ordered.id;
        ALTER TABLE hiring_managers ALTER COLUMN record_number SET NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_hiring_managers_record_number ON hiring_managers (record_number);
        PERFORM setval('hiring_manager_record_number_seq', (SELECT COALESCE(MAX(record_number), 0) + 1 FROM hiring_managers));
    END IF;
END $$;

-- ----- leads (only if table exists) -----
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'leads')
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = 'record_number')
    THEN
        ALTER TABLE leads ADD COLUMN record_number INTEGER;
        WITH ordered AS (
            SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn
            FROM leads
        )
        UPDATE leads l
        SET record_number = ordered.rn
        FROM ordered
        WHERE l.id = ordered.id;
        ALTER TABLE leads ALTER COLUMN record_number SET NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_record_number ON leads (record_number);
        PERFORM setval('lead_record_number_seq', (SELECT COALESCE(MAX(record_number), 0) + 1 FROM leads));
    END IF;
END $$;

-- ----- placements (only if table exists) -----
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'placements')
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'placements' AND column_name = 'record_number')
    THEN
        ALTER TABLE placements ADD COLUMN record_number INTEGER;
        WITH ordered AS (
            SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn
            FROM placements
        )
        UPDATE placements p
        SET record_number = ordered.rn
        FROM ordered
        WHERE p.id = ordered.id;
        ALTER TABLE placements ALTER COLUMN record_number SET NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_placements_record_number ON placements (record_number);
        PERFORM setval('placement_record_number_seq', (SELECT COALESCE(MAX(record_number), 0) + 1 FROM placements));
    END IF;
END $$;

-- ----- job_seekers (only if table exists) -----
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'job_seekers')
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'job_seekers' AND column_name = 'record_number')
    THEN
        ALTER TABLE job_seekers ADD COLUMN record_number INTEGER;
        WITH ordered AS (
            SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn
            FROM job_seekers
        )
        UPDATE job_seekers js
        SET record_number = ordered.rn
        FROM ordered
        WHERE js.id = ordered.id;
        ALTER TABLE job_seekers ALTER COLUMN record_number SET NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_job_seekers_record_number ON job_seekers (record_number);
        PERFORM setval('job_seeker_record_number_seq', (SELECT COALESCE(MAX(record_number), 0) + 1 FROM job_seekers));
    END IF;
END $$;

-- Done. Use allocate_record_number(module_type) inside a transaction when creating
-- a record; insert the returned value into record_number. On HARD delete, insert
-- (module_type, record_number) into reusable_numbers before deleting the row.
