-- Automatic posting of operational movements into the journal (chart of accounts).
--
-- Source of truth stays where it is (party_financial_movements, payment_vouchers):
-- this only MIRRORS them into journal_entries/journal_entry_lines so the account
-- ledger / account balances reports reflect shipping operations.
--
-- Safety design:
--  * Forward-only: gl_auto_posting_settings.effective_from = the day this migration
--    runs. Nothing historical is posted (gl_post_* can be called manually later).
--  * A failure in posting can NEVER block the business operation: every trigger
--    swallows its own error into gl_posting_failures.
--  * Idempotent: unique indexes allow one posting and one reversal per source row.
--  * Mapping to accounts lives in gl_account_map (editable), not hard-coded.
--  * All amounts mirror base_amount_usd (all current vouchers/cashboxes are USD).
--
-- Mapping (party debit = party owes the company):
--   shipment_shipping_fee            Dr party-control / Cr revenue_shipping
--   shipment_transfer_service_fee    Dr party-control / Cr revenue_transfer_fee
--   shipment_charge                  Dr party-control / Cr revenue_shipping
--   sender_collection_trust          Dr party-control / Cr trust_collection   (owed to senders)
--   shipment_hawala_trust            Dr party-control / Cr trust_hawala       (hawala owed out)
--   transfer_principal_paid          Dr trust_hawala  / Cr party-control      (agent paid a transfer out)
--   voucher_receipt                  Dr cash          / Cr party-control
--   payment_voucher expense          Dr expense_default / Cr cash
--   payment_voucher employee_advance Dr employee_advances [employee] / Cr cash
--   salary_record paid               Dr salary_expense (net+recovered) / Cr cash (net) / Cr employee_advances (recovered) [employee]
-- Not posted (logged in gl_posting_failures as "unsupported"): voucher_payment
-- movements, loading_dues, general_collection, transfer_payout vouchers (covered
-- by transfer_principal_paid), manual_party vouchers.
--
-- ROLLBACK (manual, not auto-applied):
--   drop trigger if exists trg_gl_party_movement on party_financial_movements;
--   drop trigger if exists trg_gl_payment_voucher on payment_vouchers;
--   -- journal entries already created (source_type = 'auto_system') stay as an audit trail;
--   -- turn posting off instead:  update gl_auto_posting_settings set enabled = false;

create table if not exists gl_auto_posting_settings (
  company_id uuid primary key references companies(id) on delete cascade,
  enabled boolean not null default true,
  effective_from date not null default current_date,
  updated_at timestamptz not null default now()
);

insert into gl_auto_posting_settings (company_id)
select id from companies where is_active
on conflict (company_id) do nothing;

create table if not exists gl_account_map (
  company_id uuid not null references companies(id) on delete cascade,
  map_key text not null,
  account_id uuid not null references chart_of_accounts(id),
  primary key (company_id, map_key)
);

create table if not exists gl_posting_failures (
  id bigserial primary key,
  source_type text not null,
  source_id uuid,
  error text not null,
  created_at timestamptz not null default now()
);

create sequence if not exists gl_auto_entry_seq;

-- 1. Accounts the mapping needs and the chart does not have yet. Skipped when the
--    code OR the name already exists, so a hand-made account is never duplicated.
insert into chart_of_accounts (company_id, account_code, account_name, account_type, normal_balance,
                               parent_account_id, is_postable, is_control_account)
select c.id, v.code, v.name, v.atype, v.nb,
       (select p.id from chart_of_accounts p where p.company_id = c.id and p.account_code = v.parent_code),
       true, false
from companies c
cross join (values
  ('2310', 'أمانات تحصيل المرسلين', 'liability', 'credit', '2000'),
  ('2410', 'أمانات الحوالات',        'liability', 'credit', '2000'),
  ('1350', 'سلف الموظفين',  'asset',     'debit',  '1000'),
  ('5400', 'رواتب وأجور',           'expense',   'debit',  '5000')
) as v(code, name, atype, nb, parent_code)
where c.is_active
  and not exists (
    select 1 from chart_of_accounts a
    where a.company_id = c.id and (a.account_code = v.code or btrim(a.account_name) = v.name)
  );

-- 2. Default mapping by account code (edit gl_account_map later to re-point).
insert into gl_account_map (company_id, map_key, account_id)
select c.id, m.k, a.id
from companies c
cross join (values
  ('cash', '1100'),
  ('revenue_shipping', '4100'),
  ('revenue_transfer_fee', '4200'),
  ('trust_collection', '2310'),
  ('trust_hawala', '2410'),
  ('salary_expense', '5400'),
  ('employee_advances', '1350'),
  ('control_customer', '1410'),
  ('control_agent', '1420'),
  ('control_sender_receiver', '1430')
) as m(k, code)
join chart_of_accounts a on a.company_id = c.id and a.account_code = m.code
where c.is_active
on conflict (company_id, map_key) do nothing;

-- expense_default: 510001 if it exists, otherwise the first postable expense account.
insert into gl_account_map (company_id, map_key, account_id)
select c.id, 'expense_default',
       coalesce(
         (select a.id from chart_of_accounts a where a.company_id = c.id and a.account_code = '510001' and a.is_postable),
         (select a.id from chart_of_accounts a
           where a.company_id = c.id and a.account_type = 'expense' and a.is_postable and a.is_active
           order by a.account_code limit 1)
       )
from companies c
where c.is_active
  and exists (select 1 from chart_of_accounts a where a.company_id = c.id and a.account_type = 'expense' and a.is_postable and a.is_active)
on conflict (company_id, map_key) do nothing;

-- 3. One posting + one reversal per source row.
create unique index if not exists uq_je_auto_post
  on journal_entries (source_reference_type, source_reference_id)
  where source_type = 'auto_system' and reversal_of_entry_id is null;
create unique index if not exists uq_je_auto_reversal
  on journal_entries (source_reference_type, source_reference_id)
  where source_type = 'auto_system' and reversal_of_entry_id is not null;

-- 4. Shared helper: create a balanced two-line entry (or its reversal).
create or replace function gl_emit_entry(
  p_company uuid, p_branch uuid, p_date date, p_desc text,
  p_ref_type text, p_ref_id uuid, p_reverse boolean,
  p_dr_account uuid, p_cr_account uuid, p_amount numeric,
  p_dr_party_type text, p_dr_party_id uuid, p_cr_party_type text, p_cr_party_id uuid
) returns uuid
language plpgsql as $$
declare
  v_orig uuid;
  v_entry uuid;
  v_no text;
begin
  if p_amount is null or p_amount <= 0 then
    return null;
  end if;

  if p_reverse then
    select id into v_orig from journal_entries
     where source_type = 'auto_system' and source_reference_type = p_ref_type
       and source_reference_id = p_ref_id and reversal_of_entry_id is null;
    if v_orig is null then
      return null; -- the original was never posted (before effective_from): nothing to reverse
    end if;
    if exists (select 1 from journal_entries
                where source_type = 'auto_system' and source_reference_type = p_ref_type
                  and source_reference_id = p_ref_id and reversal_of_entry_id is not null) then
      return null;
    end if;
  elsif exists (select 1 from journal_entries
                 where source_type = 'auto_system' and source_reference_type = p_ref_type
                   and source_reference_id = p_ref_id and reversal_of_entry_id is null) then
    return null;
  end if;

  v_no := 'AUTO-' || lpad(nextval('gl_auto_entry_seq')::text, 8, '0');
  insert into journal_entries (company_id, branch_id, entry_no, entry_date, description, source_type,
                               source_reference_type, source_reference_id, status, reversal_of_entry_id)
  values (p_company, p_branch, v_no, p_date,
          case when p_reverse then 'عكس: ' || p_desc else p_desc end,
          'auto_system', p_ref_type, p_ref_id, 'posted', v_orig)
  returning id into v_entry;

  if not p_reverse then
    insert into journal_entry_lines (journal_entry_id, line_no, account_id, debit_amount, credit_amount,
                                     base_amount_usd, party_type, party_id)
    values (v_entry, 1, p_dr_account, p_amount, 0, p_amount, p_dr_party_type, p_dr_party_id),
           (v_entry, 2, p_cr_account, 0, p_amount, p_amount, p_cr_party_type, p_cr_party_id);
  else
    insert into journal_entry_lines (journal_entry_id, line_no, account_id, debit_amount, credit_amount,
                                     base_amount_usd, party_type, party_id)
    values (v_entry, 1, p_cr_account, p_amount, 0, p_amount, p_cr_party_type, p_cr_party_id),
           (v_entry, 2, p_dr_account, 0, p_amount, p_amount, p_dr_party_type, p_dr_party_id);
    update journal_entries set status = 'reversed' where id = v_orig;
  end if;
  return v_entry;
end;
$$;

-- 4b. Multi-line variant (salaries): p_lines = [{account, debit, credit, party_type?, party_id?}, ...].
--     A reversal copies the original entry's lines with debit/credit swapped.
create or replace function gl_emit_multi(
  p_company uuid, p_branch uuid, p_date date, p_desc text,
  p_ref_type text, p_ref_id uuid, p_reverse boolean, p_lines jsonb
) returns uuid
language plpgsql as $$
declare
  v_orig uuid;
  v_entry uuid;
  v_no text;
  l jsonb;
  n int := 0;
begin
  if p_reverse then
    select id into v_orig from journal_entries
     where source_type = 'auto_system' and source_reference_type = p_ref_type
       and source_reference_id = p_ref_id and reversal_of_entry_id is null;
    if v_orig is null then return null; end if;
    if exists (select 1 from journal_entries
                where source_type = 'auto_system' and source_reference_type = p_ref_type
                  and source_reference_id = p_ref_id and reversal_of_entry_id is not null) then
      return null;
    end if;
  elsif exists (select 1 from journal_entries
                 where source_type = 'auto_system' and source_reference_type = p_ref_type
                   and source_reference_id = p_ref_id and reversal_of_entry_id is null) then
    return null;
  end if;

  v_no := 'AUTO-' || lpad(nextval('gl_auto_entry_seq')::text, 8, '0');
  insert into journal_entries (company_id, branch_id, entry_no, entry_date, description, source_type,
                               source_reference_type, source_reference_id, status, reversal_of_entry_id)
  values (p_company, p_branch, v_no, p_date,
          case when p_reverse then 'عكس: ' || p_desc else p_desc end,
          'auto_system', p_ref_type, p_ref_id, 'posted', v_orig)
  returning id into v_entry;

  if p_reverse then
    insert into journal_entry_lines (journal_entry_id, line_no, account_id, debit_amount, credit_amount,
                                     base_amount_usd, party_type, party_id)
    select v_entry, row_number() over (order by line_no), account_id, credit_amount, debit_amount,
           base_amount_usd, party_type, party_id
    from journal_entry_lines where journal_entry_id = v_orig;
    update journal_entries set status = 'reversed' where id = v_orig;
  else
    for l in select * from jsonb_array_elements(p_lines) loop
      n := n + 1;
      insert into journal_entry_lines (journal_entry_id, line_no, account_id, debit_amount, credit_amount,
                                       base_amount_usd, party_type, party_id)
      values (v_entry, n, (l->>'account')::uuid, (l->>'debit')::numeric, (l->>'credit')::numeric,
              greatest((l->>'debit')::numeric, (l->>'credit')::numeric),
              l->>'party_type', nullif(l->>'party_id', '')::uuid);
    end loop;
  end if;
  return v_entry;
end;
$$;

-- 5. Party movements.
create or replace function gl_post_party_movement(p_id uuid, p_reverse boolean default false)
returns uuid
language plpgsql as $$
declare
  m party_financial_movements%rowtype;
  v_company uuid;
  v_set gl_auto_posting_settings%rowtype;
  v_date date;
  v_party_acct uuid;
  v_counter uuid;
  v_counter_key text;
  v_party_debit boolean;
begin
  select * into m from party_financial_movements where id = p_id;
  if not found then return null; end if;

  v_company := coalesce(
    (select b.company_id from branches b where b.id = m.branch_id),
    (select c.id from companies c where c.is_active order by c.created_at limit 1)
  );
  select * into v_set from gl_auto_posting_settings where company_id = v_company;
  if not found or not v_set.enabled then return null; end if;

  v_date := (m.created_at at time zone 'Asia/Damascus')::date;
  if v_date < v_set.effective_from then return null; end if;

  v_counter_key := case m.movement_type
    when 'shipment_shipping_fee' then 'revenue_shipping'
    when 'shipment_charge' then 'revenue_shipping'
    when 'shipment_transfer_service_fee' then 'revenue_transfer_fee'
    when 'sender_collection_trust' then 'trust_collection'
    when 'shipment_hawala_trust' then 'trust_hawala'
    when 'transfer_principal_paid' then 'trust_hawala'
    when 'voucher_receipt' then 'cash'
    else null end;
  if v_counter_key is null then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('party_financial_movement', m.id, 'unsupported movement_type ' || m.movement_type);
    return null;
  end if;

  select account_id into v_party_acct from gl_account_map
   where company_id = v_company and map_key = 'control_' || m.party_type;
  select account_id into v_counter from gl_account_map
   where company_id = v_company and map_key = v_counter_key;
  if v_party_acct is null or v_counter is null then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('party_financial_movement', m.id, 'missing account mapping for ' || m.party_type || ' / ' || v_counter_key);
    return null;
  end if;

  v_party_debit := m.direction in ('debit', 'inflow');
  -- voucher_receipt rows carry direction=credit on the party (they paid us); the
  -- generic rule below handles it: party credit => counter debit.
  if v_party_debit then
    return gl_emit_entry(v_company, m.branch_id, v_date, 'حركة ' || m.movement_type, 'party_financial_movement', m.id, p_reverse,
                         v_party_acct, v_counter, m.base_amount_usd, m.party_type, m.party_id, null, null);
  else
    return gl_emit_entry(v_company, m.branch_id, v_date, 'حركة ' || m.movement_type, 'party_financial_movement', m.id, p_reverse,
                         v_counter, v_party_acct, m.base_amount_usd, null, null, m.party_type, m.party_id);
  end if;
end;
$$;

create or replace function trg_gl_party_movement() returns trigger
language plpgsql as $$
begin
  begin
    if tg_op = 'INSERT' then
      perform gl_post_party_movement(new.id, false);
    elsif coalesce(old.is_reversal, false) = false and coalesce(new.is_reversal, false) = true then
      perform gl_post_party_movement(new.id, true);
    end if;
  exception when others then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('party_financial_movement', new.id, sqlerrm);
  end;
  return null;
end;
$$;

drop trigger if exists trg_gl_party_movement on party_financial_movements;
create trigger trg_gl_party_movement
  after insert or update of is_reversal on party_financial_movements
  for each row execute function trg_gl_party_movement();

-- 6. Payment vouchers: expenses and employee advances paid out of a cashbox.
--    (Salaries are posted from salary_records below, so the advance-recovery leg is exact.)
create or replace function gl_post_payment_voucher(p_id uuid, p_reverse boolean default false)
returns uuid
language plpgsql as $$
declare
  v payment_vouchers%rowtype;
  v_set gl_auto_posting_settings%rowtype;
  v_date date;
  v_debit uuid;
  v_cash uuid;
  v_emp uuid;
begin
  select * into v from payment_vouchers where id = p_id;
  if not found then return null; end if;
  if v.related_entity_type not in ('expense', 'employee_advance') then return null; end if;

  select * into v_set from gl_auto_posting_settings where company_id = v.company_id;
  if not found or not v_set.enabled then return null; end if;
  v_date := (v.created_at at time zone 'Asia/Damascus')::date;
  if v_date < v_set.effective_from then return null; end if;

  select account_id into v_debit from gl_account_map
   where company_id = v.company_id
     and map_key = case v.related_entity_type when 'employee_advance' then 'employee_advances' else 'expense_default' end;
  select account_id into v_cash from gl_account_map where company_id = v.company_id and map_key = 'cash';
  if v_debit is null or v_cash is null then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('payment_voucher', v.id, 'missing account mapping for ' || v.related_entity_type);
    return null;
  end if;

  if v.related_entity_type = 'employee_advance' then
    select employee_id into v_emp from employee_advances where id = v.related_entity_id;
    return gl_emit_entry(v.company_id, v.branch_id, v_date, 'سلفة موظف ' || v.voucher_no, 'payment_voucher', v.id, p_reverse,
                         v_debit, v_cash, v.base_amount_usd, 'employee', v_emp, null, null);
  end if;
  return gl_emit_entry(v.company_id, v.branch_id, v_date, 'سند دفع ' || v.voucher_no, 'payment_voucher', v.id, p_reverse,
                       v_debit, v_cash, v.base_amount_usd, null, null, null, null);
end;
$$;

create or replace function trg_gl_payment_voucher() returns trigger
language plpgsql as $$
begin
  begin
    if new.status = 'confirmed' and (tg_op = 'INSERT' or old.status is distinct from 'confirmed') then
      perform gl_post_payment_voucher(new.id, false);
    elsif tg_op = 'UPDATE' and old.status = 'confirmed' and new.status = 'cancelled' then
      perform gl_post_payment_voucher(new.id, true);
    end if;
  exception when others then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('payment_voucher', new.id, sqlerrm);
  end;
  return null;
end;
$$;

drop trigger if exists trg_gl_payment_voucher on payment_vouchers;
create trigger trg_gl_payment_voucher
  after insert or update of status on payment_vouchers
  for each row execute function trg_gl_payment_voucher();

-- 7. Salaries: posted when a salary record becomes 'paid'.
--      Dr salary expense (net paid + advances recovered)
--      Cr cash (net paid)
--      Cr employee advances (advances recovered)  [party = employee]
create or replace function gl_post_salary_record(p_id uuid, p_reverse boolean default false)
returns uuid
language plpgsql as $$
declare
  s salary_records%rowtype;
  v_set gl_auto_posting_settings%rowtype;
  v_date date;
  v_rate numeric;
  v_expense uuid;
  v_cash uuid;
  v_adv uuid;
  v_paid_usd numeric(14,2);
  v_ded_usd numeric(14,2);
  v_gross_usd numeric(14,2);
  v_lines jsonb;
begin
  select * into s from salary_records where id = p_id;
  if not found then return null; end if;

  select * into v_set from gl_auto_posting_settings where company_id = s.company_id;
  if not found or not v_set.enabled then return null; end if;
  v_date := (coalesce(s.paid_at, now()) at time zone 'Asia/Damascus')::date;
  if v_date < v_set.effective_from then return null; end if;

  v_rate := case when upper(s.currency) = 'USD' then 1
                 else (select pv.exchange_rate_to_usd from payment_vouchers pv where pv.id = s.salary_payment_voucher_id) end;
  if v_rate is null then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('salary_record', s.id, 'no USD rate for ' || s.currency || ' salary without a payment voucher');
    return null;
  end if;

  select account_id into v_expense from gl_account_map where company_id = s.company_id and map_key = 'salary_expense';
  select account_id into v_cash from gl_account_map where company_id = s.company_id and map_key = 'cash';
  select account_id into v_adv from gl_account_map where company_id = s.company_id and map_key = 'employee_advances';
  if v_expense is null or v_cash is null or v_adv is null then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('salary_record', s.id, 'missing account mapping for salary');
    return null;
  end if;

  v_paid_usd := round(coalesce(s.paid_amount, 0) * v_rate, 2);
  v_ded_usd := round(coalesce(s.advance_deductions, 0) * v_rate, 2);
  v_gross_usd := v_paid_usd + v_ded_usd;
  if v_gross_usd <= 0 then return null; end if;

  v_lines := jsonb_build_array(jsonb_build_object('account', v_expense, 'debit', v_gross_usd, 'credit', 0));
  if v_paid_usd > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account', v_cash, 'debit', 0, 'credit', v_paid_usd));
  end if;
  if v_ded_usd > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object(
      'account', v_adv, 'debit', 0, 'credit', v_ded_usd, 'party_type', 'employee', 'party_id', s.employee_id));
  end if;

  return gl_emit_multi(s.company_id, s.branch_id, v_date, 'راتب موظف ' || s.period_month || '/' || s.period_year,
                       'salary_record', s.id, p_reverse, v_lines);
end;
$$;

create or replace function trg_gl_salary_record() returns trigger
language plpgsql as $$
begin
  begin
    if new.payment_status = 'paid' and old.payment_status is distinct from 'paid' then
      perform gl_post_salary_record(new.id, false);
    elsif old.payment_status = 'paid' and new.payment_status is distinct from 'paid' then
      perform gl_post_salary_record(new.id, true);
    end if;
  exception when others then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('salary_record', new.id, sqlerrm);
  end;
  return null;
end;
$$;

drop trigger if exists trg_gl_salary_record on salary_records;
create trigger trg_gl_salary_record
  after update of payment_status on salary_records
  for each row execute function trg_gl_salary_record();
