-- ADR-0228 D4/D5. Preserve the pre-existing v1 header verdict without
-- granting the API access to either sealed column. 30 = 1 + 12 + 16 + 1.
ALTER TABLE public.provider_link ADD COLUMN vault_status_format smallint
  GENERATED ALWAYS AS (CASE
    WHEN envelope_format = 1 AND octet_length(bearer_ciphertext) >= 30
    THEN CASE WHEN get_byte(bearer_ciphertext, 0) = 1 THEN 1 ELSE 0 END
    ELSE 0 END) STORED;
ALTER TABLE public.provider_link_chain ADD COLUMN vault_status_format smallint
  GENERATED ALWAYS AS (CASE
    WHEN envelope_format = 1 AND octet_length(bearer_ciphertext) >= 30
    THEN CASE WHEN get_byte(bearer_ciphertext, 0) = 1 THEN 1 ELSE 0 END
    ELSE 0 END) STORED;

-- BEGIN model-vault-column-lockdown (#7662, ADR-0228 D4)
-- Replace blanket SELECT grants after each bootstrap. The pre-migration
-- pass may lack tables or individual columns, and a fresh DB may lack roles.
DO $vault$
DECLARE
  t text;
  r name;
  col text;
  rel regclass;
  metadata text;
BEGIN
  FOREACH t IN ARRAY ARRAY['provider_link', 'provider_link_chain', 'personal_provider_link'] LOOP
    rel := to_regclass('public.' || t);
    CONTINUE WHEN rel IS NULL;
    SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO metadata
      FROM pg_attribute
     WHERE attrelid = rel AND attnum > 0 AND NOT attisdropped
       AND attname IN (
         'vault_status_format', 'id', 'credential_id', 'position', 'enabled', 'base_url',
         'mode', 'provider_format', 'updated_by', 'updated_at', 'created_at',
         'bearer_kind', 'bearer_last4', 'bearer_unsafe', 'envelope_format',
         'envelope_body_generation', 'envelope_wrap_generation', 'envelope_master_key_ref',
         'workspace_id', 'owner_member_id', 'format', 'label', 'issued_by', 'issued_at',
         'revoked_at', 'revoked_by'
       );
    EXECUTE format('REVOKE SELECT ON TABLE %s FROM PUBLIC', rel);
    FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN
      ('momo_app', 'momo_relay', 'momo_notifier', 'momo_worker') LOOP
      IF r = 'momo_worker' THEN
        EXECUTE format('GRANT SELECT ON TABLE %s TO momo_worker', rel);
      ELSE
        EXECUTE format('REVOKE SELECT ON TABLE %s FROM %I', rel, r);
        IF r = 'momo_app' THEN
          EXECUTE format('GRANT SELECT (%s) ON TABLE %s TO momo_app', metadata, rel);
        END IF;
      END IF;
      FOREACH col IN ARRAY ARRAY['bearer_ciphertext', 'sealed_envelope'] LOOP
        CONTINUE WHEN NOT EXISTS (SELECT FROM pg_attribute
          WHERE attrelid = rel AND attname = col AND NOT attisdropped);
        IF r <> 'momo_worker' THEN
          EXECUTE format('REVOKE SELECT (%I) ON TABLE %s FROM %I', col, rel, r);
        END IF;
        IF has_column_privilege(r, rel, col, 'SELECT') IS DISTINCT FROM (r = 'momo_worker') THEN
          RAISE EXCEPTION 'unexpected model vault SELECT for % on %.%', r, t, col;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $vault$;
-- END model-vault-column-lockdown
