-- =============================================================================
-- Fix Record Number Gaps
-- This migration detects gaps in record_number sequences for all modules
-- and inserts missing numbers into the reusable_numbers pool so they get
-- filled by the next allocate_record_number() calls.
-- It also purges stale entries (numbers that exist in the table but are
-- still in reusable_numbers) and resets sequences properly.
-- =============================================================================

-- Helper function: clean stale entries and populate reusable_numbers with gaps
CREATE OR REPLACE FUNCTION fill_record_number_gaps(
    p_module_type TEXT,
    p_table_name TEXT
) RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_max INTEGER;
    v_gap_count INTEGER := 0;
    v_purged INTEGER := 0;
BEGIN
    -- Step 1: PURGE stale entries — remove numbers from reusable_numbers
    -- that actually DO exist in the target table (prevents duplicate key errors)
    EXECUTE format(
        'DELETE FROM reusable_numbers rn
         WHERE rn.module_type = $1
         AND EXISTS (
             SELECT 1 FROM %I t WHERE t.record_number = rn.number
         )',
        p_table_name
    ) USING p_module_type;

    GET DIAGNOSTICS v_purged = ROW_COUNT;
    IF v_purged > 0 THEN
        RAISE NOTICE 'Module %: purged % stale reusable_numbers entries', p_module_type, v_purged;
    END IF;

    -- Step 2: Find the current maximum record_number in the module's table
    EXECUTE format('SELECT COALESCE(MAX(record_number), 0) FROM %I', p_table_name) INTO v_max;

    IF v_max <= 1 THEN
        RETURN 0; -- Nothing to fill
    END IF;

    -- Step 3: Insert all numbers from 1..max that are NOT in the table
    -- AND are NOT already in reusable_numbers
    EXECUTE format(
        'INSERT INTO reusable_numbers (module_type, number)
         SELECT $1, g.n
         FROM generate_series(1, $2) AS g(n)
         WHERE NOT EXISTS (
             SELECT 1 FROM %I WHERE record_number = g.n
         )
         AND NOT EXISTS (
             SELECT 1 FROM reusable_numbers WHERE module_type = $1 AND number = g.n
         )
         ON CONFLICT DO NOTHING',
        p_table_name
    ) USING p_module_type, v_max;

    GET DIAGNOSTICS v_gap_count = ROW_COUNT;

    -- Step 4: Reset the sequence to max so new allocations continue from there
    -- (nextval will return max+1 when reusable pool is exhausted)
    EXECUTE format(
        'SELECT setval(%L, $1)',
        p_module_type || '_record_number_seq'
    ) USING v_max;

    RAISE NOTICE 'Module %: max=%, gaps filled=%, stale purged=%', p_module_type, v_max, v_gap_count, v_purged;
    RETURN v_gap_count;
END;
$$;

-- Run gap detection for each module (only if the table exists)

-- Jobs
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='jobs') THEN
        PERFORM fill_record_number_gaps('job', 'jobs');
    END IF;
END $$;

-- Organizations
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='organizations') THEN
        PERFORM fill_record_number_gaps('organization', 'organizations');
    END IF;
END $$;

-- Tasks
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='tasks') THEN
        PERFORM fill_record_number_gaps('task', 'tasks');
    END IF;
END $$;

-- Hiring Managers
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='hiring_managers') THEN
        PERFORM fill_record_number_gaps('hiring_manager', 'hiring_managers');
    END IF;
END $$;

-- Leads
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='leads') THEN
        PERFORM fill_record_number_gaps('lead', 'leads');
    END IF;
END $$;

-- Placements
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='placements') THEN
        PERFORM fill_record_number_gaps('placement', 'placements');
    END IF;
END $$;

-- Job Seekers
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='job_seekers') THEN
        PERFORM fill_record_number_gaps('job_seeker', 'job_seekers');
    END IF;
END $$;
