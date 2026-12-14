-- 기억 입력 거르개(mem_looks_like_secret)에 개인정보 5종(주민·외국인번호·카드·휴대전화·계좌) 추가 (#7367)
--   근거: ADR-0196 D4(입력 필터) · 에이전트 기억 조사(2026-12-14) 1.2절
--
-- 기존 기억 쓰기 경로(mem_add_item · mem_propose_item · mem_accept_proposal · mem_edit_item ·
-- mem_cons_propose · mem_topic_label_clean · mem_topic_set_summary)는 모두 public.mem_looks_like_secret(text)
-- 하나를 부른다. 이 파일은 5종 개인정보 판정용 순수 IMMUTABLE SECURITY INVOKER 보조 함수 5개를 만들고
-- public.mem_looks_like_secret(text)를 CREATE OR REPLACE 하여 추출 · 제안 · 편집 · 주제까지 한 선을
-- 지나게 한다. Rust momo_agent::memory::looks_like_secret 과 같은 공용 표본 파일
-- (server-rust/crates/momo-agent/tests/fixtures/memory_secret_shapes.json)으로 시험한다.
--
-- 보안 경계:
--   * 새 테이블 0개, 새 SECURITY DEFINER 함수 0개, 쓰기 경로 BYPASSRLS 없음.
--   * 모든 신규 함수는 테이블·GUC를 읽지 않는 순수 IMMUTABLE SECURITY INVOKER + search_path 고정이다.
--   * DEFINER_ALLOW_LIST(L-9, 87개) · tenant_catalog_pg 허용 목록 변경 없음.
--   * mem_looks_like_secret 본문의 "SELECT COALESCE(" 시작 형태를 보존해 기존 변조 시험과 호환된다.
--   * schema_v0.sql 및 기존 migration 무수정, 재실행(멱등) 가능.
-- =============================================================================

-- ── 1. 주민등록번호 (검증 숫자 + 달력 날짜 확인) ────────────────────────────────
CREATE OR REPLACE FUNCTION public.mem_looks_like_rrn(p_text text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_m text[];
  v_d text;
  v_yy int;
  v_mm int;
  v_dd int;
  v_g int;
  v_year int;
  v_max_dd int;
  v_sum int;
  v_weights int[] := ARRAY[2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5];
  v_i int;
BEGIN
  IF p_text IS NULL OR p_text = '' THEN
    RETURN false;
  END IF;
  FOR v_m IN
    SELECT m FROM pg_catalog.regexp_matches(
      p_text,
      '(?:^|[^0-9A-Za-z-])([0-9]{6})-([1-4][0-9]{6})(?![0-9A-Za-z-])',
      'g'
    ) AS m
    UNION ALL
    SELECT m FROM pg_catalog.regexp_matches(
      p_text,
      '(?:주민등록번호|주민번호|주민등록|(?:^|[^0-9A-Za-z])rrn)(?:[[:space:]:=]|은|는|이|가)*([0-9]{6})[ -]?([1-4][0-9]{6})(?![0-9A-Za-z-])',
      'gi'
    ) AS m
  LOOP
    v_d := v_m[1] || v_m[2];
    v_yy := pg_catalog.substr(v_d, 1, 2)::int;
    v_mm := pg_catalog.substr(v_d, 3, 2)::int;
    v_dd := pg_catalog.substr(v_d, 5, 2)::int;
    v_g  := pg_catalog.substr(v_d, 7, 1)::int;
    IF v_mm < 1 OR v_mm > 12 THEN CONTINUE; END IF;
    v_year := CASE WHEN v_g IN (1, 2) THEN 1900 + v_yy ELSE 2000 + v_yy END;
    v_max_dd := CASE
      WHEN v_mm IN (1, 3, 5, 7, 8, 10, 12) THEN 31
      WHEN v_mm IN (4, 6, 9, 11) THEN 30
      WHEN (v_year % 4 = 0 AND v_year % 100 <> 0) OR (v_year % 400 = 0) THEN 29
      ELSE 28
    END;
    IF v_dd < 1 OR v_dd > v_max_dd THEN CONTINUE; END IF;
    v_sum := 0;
    FOR v_i IN 1..12 LOOP
      v_sum := v_sum + pg_catalog.substr(v_d, v_i, 1)::int * v_weights[v_i];
    END LOOP;
    IF ((11 - (v_sum % 11)) % 10) = pg_catalog.substr(v_d, 13, 1)::int THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END
$$;

-- ── 2. 외국인등록번호 (검증 숫자 + 달력 날짜 확인) ──────────────────────────────
CREATE OR REPLACE FUNCTION public.mem_looks_like_frn(p_text text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_m text[];
  v_d text;
  v_yy int;
  v_mm int;
  v_dd int;
  v_g int;
  v_year int;
  v_max_dd int;
  v_sum int;
  v_weights int[] := ARRAY[2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5];
  v_i int;
BEGIN
  IF p_text IS NULL OR p_text = '' THEN
    RETURN false;
  END IF;
  FOR v_m IN
    SELECT m FROM pg_catalog.regexp_matches(
      p_text,
      '(?:^|[^0-9A-Za-z-])([0-9]{6})-([5-8][0-9]{6})(?![0-9A-Za-z-])',
      'g'
    ) AS m
    UNION ALL
    SELECT m FROM pg_catalog.regexp_matches(
      p_text,
      '(?:외국인등록번호|외국인번호|외국인등록|(?:^|[^0-9A-Za-z])frn)(?:[[:space:]:=]|은|는|이|가)*([0-9]{6})[ -]?([5-8][0-9]{6})(?![0-9A-Za-z-])',
      'gi'
    ) AS m
  LOOP
    v_d := v_m[1] || v_m[2];
    v_yy := pg_catalog.substr(v_d, 1, 2)::int;
    v_mm := pg_catalog.substr(v_d, 3, 2)::int;
    v_dd := pg_catalog.substr(v_d, 5, 2)::int;
    v_g  := pg_catalog.substr(v_d, 7, 1)::int;
    IF v_mm < 1 OR v_mm > 12 THEN CONTINUE; END IF;
    v_year := CASE WHEN v_g IN (5, 6) THEN 1900 + v_yy ELSE 2000 + v_yy END;
    v_max_dd := CASE
      WHEN v_mm IN (1, 3, 5, 7, 8, 10, 12) THEN 31
      WHEN v_mm IN (4, 6, 9, 11) THEN 30
      WHEN (v_year % 4 = 0 AND v_year % 100 <> 0) OR (v_year % 400 = 0) THEN 29
      ELSE 28
    END;
    IF v_dd < 1 OR v_dd > v_max_dd THEN CONTINUE; END IF;
    v_sum := 0;
    FOR v_i IN 1..12 LOOP
      v_sum := v_sum + pg_catalog.substr(v_d, v_i, 1)::int * v_weights[v_i];
    END LOOP;
    IF ((13 - (v_sum % 11)) % 10) = pg_catalog.substr(v_d, 13, 1)::int THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END
$$;

-- ── 3. 카드 번호 (IIN/BIN + Luhn 검증 숫자) ────────────────────────────────────
CREATE OR REPLACE FUNCTION public.mem_looks_like_card_number(p_text text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_m text[];
  v_d text;
  v_len int;
  v_iin4 int;
  v_iin_ok boolean;
  v_sum int;
  v_alt boolean;
  v_digit int;
  v_i int;
BEGIN
  IF p_text IS NULL OR p_text = '' THEN
    RETURN false;
  END IF;
  FOR v_m IN
    SELECT m FROM pg_catalog.regexp_matches(
      p_text,
      '(?:^|[^0-9A-Za-z-])([0-9]{4}-[0-9]{4}-[0-9]{4}-[0-9]{4}|[0-9]{4} [0-9]{4} [0-9]{4} [0-9]{4}|3[47][0-9]{2}-[0-9]{6}-[0-9]{5}|3[47][0-9]{2} [0-9]{6} [0-9]{5}|3[47][0-9]{2}-[0-9]{4}-[0-9]{4}-[0-9]{3}|3[47][0-9]{2} [0-9]{4} [0-9]{4} [0-9]{3}|3(?:0[0-5]|[689][0-9])[0-9]-[0-9]{6}-[0-9]{4}|3(?:0[0-5]|[689][0-9])[0-9] [0-9]{6} [0-9]{4})(?![0-9A-Za-z-])',
      'g'
    ) AS m
    UNION ALL
    SELECT m FROM pg_catalog.regexp_matches(
      p_text,
      '(?:신용카드|체크카드|법인카드|카드번호|카드|(?:^|[^0-9A-Za-z])card)(?:[[:space:]:=#]|번호|은|는|이|가)*([0-9]{14,16})(?![0-9A-Za-z-])',
      'gi'
    ) AS m
  LOOP
    v_d := pg_catalog.translate(v_m[1], '- ', '');
    v_len := pg_catalog.length(v_d);
    IF v_len NOT BETWEEN 14 AND 16 THEN CONTINUE; END IF;
    -- 모두 같은 숫자(예: 0000-0000-0000-0000)는 카드가 아니다.
    IF pg_catalog.replace(v_d, pg_catalog.substr(v_d, 1, 1), '') = '' THEN CONTINUE; END IF;
    v_iin4 := pg_catalog.substr(v_d, 1, 4)::int;
    v_iin_ok := CASE
      WHEN v_len = 14 THEN v_d ~ '^3(0[0-5]|[689][0-9])'
      WHEN v_len = 15 THEN v_d ~ '^3[47]'
      WHEN v_len = 16 THEN
        v_d ~ '^[4569]'
        OR v_iin4 BETWEEN 2221 AND 2720
        OR v_iin4 BETWEEN 3528 AND 3589
      ELSE false
    END;
    IF NOT v_iin_ok THEN CONTINUE; END IF;
    v_sum := 0;
    v_alt := false;
    FOR v_i IN REVERSE v_len..1 LOOP
      v_digit := pg_catalog.substr(v_d, v_i, 1)::int;
      IF v_alt THEN
        v_digit := v_digit * 2;
        IF v_digit > 9 THEN v_digit := v_digit - 9; END IF;
      END IF;
      v_sum := v_sum + v_digit;
      v_alt := NOT v_alt;
    END LOOP;
    IF v_sum % 10 = 0 THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END
$$;

-- ── 4. 휴대전화 번호 (국내 010/01x 구분자 · +82 국제 · 낱말 붙임) ───────────────
CREATE OR REPLACE FUNCTION public.mem_looks_like_mobile_phone(p_text text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE(
    p_text ~ '(?:^|[^0-9A-Za-z_.-])(?:010-[0-9]{4}-[0-9]{4}|010\.[0-9]{4}\.[0-9]{4}|010 [0-9]{4} [0-9]{4}|01[16789]-[0-9]{3,4}-[0-9]{4}|01[16789]\.[0-9]{3,4}\.[0-9]{4}|01[16789] [0-9]{3,4} [0-9]{4})(?![0-9A-Za-z_-]|\.[0-9A-Za-z])'
    OR p_text ~ '(?:^|[^0-9A-Za-z_.-])\+82[- ]0?(?:10[- ][0-9]{4}[- ][0-9]{4}|1[16789][- ][0-9]{3,4}[- ][0-9]{4})(?![0-9A-Za-z_-]|\.[0-9A-Za-z])'
    OR p_text ~* '(?:휴대전화|휴대폰|핸드폰|전화번호|연락처|폰번호|모바일|전화|(?:^|[^0-9A-Za-z])(?:phone|mobile|tel|hp))(?:[[:space:]:=]|번호|은|는|이|가)*(?:010[0-9]{8}|01[16789][0-9]{7,8})(?![0-9A-Za-z_-]|\.[0-9A-Za-z])',
    false)
$$;

-- ── 5. 계좌 번호 꼴 (은행/계좌 문맥 + 10..14자리 2~4구간 또는 붙임) ─────────────
CREATE OR REPLACE FUNCTION public.mem_looks_like_account_number(p_text text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_m text[];
  v_digits text;
  v_strong_kr text := '(?:계좌|통장|예금주|은행|카카오뱅크|카뱅|토스뱅크|케이뱅크|새마을금고|신한(?!카드)|농협(?!카드)|수협|신협|우체국|kb국민(?!카드)|ibk기업(?!카드)|nh농협(?!카드)|sc제일)';
  v_strong_en text := '(?:(?:^|[^0-9A-Za-z])(?:bank[[:space:]]+account|account[[:space:]]+num(?:ber)?|account[[:space:]]+no\.?|acct)(?![0-9A-Za-z]))';
  v_strong_tx_kr text := '(?:계좌|통장|예금주|은행|카카오뱅크|카뱅|토스뱅크|케이뱅크|새마을금고|신한(?!카드)|농협(?!카드)|수협|신협|우체국|kb국민(?!카드)|ibk기업(?!카드)|nh농협(?!카드)|sc제일|입금|송금|이체)';
  v_hyph34 text := '([0-9]{2,6}-[0-9]{2,6}-[0-9]{2,7}(?:-[0-9]{1,4})?)';
  v_hyph2  text := '([0-9]{3,6}-[0-9]{5,8})';
BEGIN
  IF p_text IS NULL OR p_text = '' THEN
    RETURN false;
  END IF;
  -- (a) 강한 계좌/은행/이체 낱말이 앞쪽 24자 안에 있는 3~4구간 하이픈 계좌
  -- (b) 강한 계좌/은행/이체 낱말이 뒤쪽 20자 안에 있는 3~4구간 하이픈 계좌
  -- (c) 짧은 은행명(국민·우리·하나·기업·토스) 바로 뒤의 3~4구간 하이픈 계좌
  -- (d) 강한 계좌/은행 낱말이 앞쪽 16자 안에 있는 2구간 하이픈 계좌
  FOR v_m IN
    SELECT m FROM pg_catalog.regexp_matches(
      p_text,
      '(?:' || v_strong_tx_kr || '(?:[^0-9\n]{0,23}[^0-9A-Za-z\n-])?|' || v_strong_en || '[^0-9\n]{0,23}[^0-9A-Za-z\n-])' || v_hyph34 || '(?![0-9A-Za-z-])',
      'gi'
    ) AS m
    UNION ALL
    SELECT m FROM pg_catalog.regexp_matches(
      p_text,
      '(?:^|[^0-9A-Za-z-])' || v_hyph34 || '(?![0-9A-Za-z-])[^0-9\n]{0,20}(?:' || v_strong_tx_kr || '|' || v_strong_en || ')',
      'gi'
    ) AS m
    UNION ALL
    SELECT m FROM pg_catalog.regexp_matches(
      p_text,
      '(?:국민|우리|하나|기업|토스)(?!카드)[[:space:]:=]+' || v_hyph34 || '(?![0-9A-Za-z-])',
      'gi'
    ) AS m
    UNION ALL
    SELECT m FROM pg_catalog.regexp_matches(
      p_text,
      '(?:' || v_strong_kr || '(?:[^0-9\n]{0,15}[^0-9A-Za-z\n-])?|' || v_strong_en || '[^0-9\n]{0,15}[^0-9A-Za-z\n-])' || v_hyph2 || '(?![0-9A-Za-z-])',
      'gi'
    ) AS m
  LOOP
    v_digits := pg_catalog.replace(v_m[1], '-', '');
    IF pg_catalog.length(v_digits) BETWEEN 10 AND 14
       AND v_m[1] !~ '^01[016789]-' THEN
      RETURN true;
    END IF;
  END LOOP;
  -- (e) 강한 계좌/은행 낱말 바로 뒤의 붙임 10~14자리 숫자
  FOR v_m IN
    SELECT m FROM pg_catalog.regexp_matches(
      p_text,
      '(?:' || v_strong_kr || '|' || v_strong_en || ')(?:[[:space:]:=#]|번호|은|는|이|가)*([0-9]{10,14})(?![0-9A-Za-z-])',
      'gi'
    ) AS m
  LOOP
    IF NOT (pg_catalog.length(v_m[1]) IN (10, 11) AND v_m[1] ~ '^01[016789]') THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END
$$;

-- ── 6. 공용 거르개 갱신: 자격 증명 + 개인정보 5종 ─────────────────────────────────
-- 기존 "SELECT COALESCE(" 시작 형태와 시그니처(text)를 그대로 유지한다.
CREATE OR REPLACE FUNCTION public.mem_looks_like_secret(p_text text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE(
    p_text ~ '(sk-[A-Za-z0-9_-]{20,}|sk_(live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[bpa]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{30,}|AKIA[0-9A-Z]{16}|ya29[.][A-Za-z0-9_-]{20,}|SG[.][A-Za-z0-9_-]{16,}|whsec_[A-Za-z0-9+/=_-]{16,}|eyJ[A-Za-z0-9_-]{8,}[.][A-Za-z0-9_-]{8,}[.]|-----BEGIN [A-Z ]*PRIVATE KEY)'
    OR p_text ~* 'bearer[[:space:]]+[A-Za-z0-9._~+/=-]{20,}'
    OR p_text ~* '[a-z][a-z0-9+.-]*://[^[:space:]/:@]+:[^[:space:]/@]+@'
    OR p_text ~* '(비밀번호|패스워드|암호|password|passwd|pwd)[[:space:]]*(는|은|이|가|:|=|[[:space:]]is)?[[:space:]]*(?=[^[:space:]]*[0-9!@#$%^&*])[!-~]{6,}'
    OR public.mem_looks_like_rrn(p_text)
    OR public.mem_looks_like_frn(p_text)
    OR public.mem_looks_like_card_number(p_text)
    OR public.mem_looks_like_mobile_phone(p_text)
    OR public.mem_looks_like_account_number(p_text),
    false)
$$;

COMMENT ON FUNCTION public.mem_looks_like_rrn(text) IS
  '#7367 (ADR-0196 D4): 주민등록번호 모양(달력 날짜 + 검증 숫자) 판정. 순수 IMMUTABLE SECURITY INVOKER.';
COMMENT ON FUNCTION public.mem_looks_like_frn(text) IS
  '#7367 (ADR-0196 D4): 외국인등록번호 모양(달력 날짜 + 검증 숫자) 판정. 순수 IMMUTABLE SECURITY INVOKER.';
COMMENT ON FUNCTION public.mem_looks_like_card_number(text) IS
  '#7367 (ADR-0196 D4): 카드 번호 모양(IIN/BIN + Luhn 검증 숫자) 판정. 순수 IMMUTABLE SECURITY INVOKER.';
COMMENT ON FUNCTION public.mem_looks_like_mobile_phone(text) IS
  '#7367 (ADR-0196 D4): 휴대전화 번호 모양(010/01x · +82) 판정. 순수 IMMUTABLE SECURITY INVOKER.';
COMMENT ON FUNCTION public.mem_looks_like_account_number(text) IS
  '#7367 (ADR-0196 D4): 계좌 번호 꼴(은행/계좌 문맥 + 10..14자리) 판정. 순수 IMMUTABLE SECURITY INVOKER.';
COMMENT ON FUNCTION public.mem_looks_like_secret(text) IS
  '#3168 M-6 · #7367 (ADR-0196 D4): 기억 입력 거르개 — 자격 증명 + 개인정보 5종 판정. Rust momo_agent::memory::looks_like_secret 와 같은 공용 표본 파일로 시험.';
