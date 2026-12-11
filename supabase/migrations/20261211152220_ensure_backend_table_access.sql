-- Optional Overview migration for the Supabase SQL Editor.
-- Run when the access check reports MISSING GRANT and all seven tables exist.
-- The single DO statement is atomic. Re-run the check after it succeeds.
DO $repair$
DECLARE
    target record;
    missing text;
BEGIN
    IF NOT has_schema_privilege('service_role', 'public', 'USAGE') THEN
        GRANT USAGE ON SCHEMA public TO service_role;
    END IF;

    FOR target IN
        SELECT * FROM (VALUES
            ('profiles',         ARRAY['SELECT', 'INSERT']),
            ('classes',          ARRAY['SELECT', 'INSERT', 'UPDATE']),
            ('class_members',    ARRAY['SELECT', 'INSERT']),
            ('assignments',      ARRAY['SELECT', 'INSERT', 'UPDATE']),
            ('submissions',      ARRAY['SELECT', 'INSERT', 'UPDATE']),
            ('keystroke_logs',   ARRAY['SELECT', 'INSERT']),
            ('teacher_settings', ARRAY['SELECT', 'INSERT', 'UPDATE'])
        ) AS required(table_name, privileges)
    LOOP
        SELECT string_agg(privilege, ', ') INTO missing
        FROM unnest(target.privileges) AS p(privilege)
        WHERE NOT has_table_privilege('service_role', format('public.%I', target.table_name), privilege);

        IF missing IS NOT NULL THEN
            EXECUTE format('GRANT %s ON TABLE public.%I TO service_role', missing, target.table_name);
        END IF;
    END LOOP;
END
$repair$;
