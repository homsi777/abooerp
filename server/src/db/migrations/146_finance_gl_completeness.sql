-- 146: Finance GL completeness (additive, idempotent, zero-deletion).
--  1. Fix COA account 141001 (under 1410 asset) misclassified as revenue -> asset/debit.
--  2. Add missing core COA accounts: 3010 رأس المال, 5500 فروقات أسعار صرف, and
--     shipping expense sub-accounts under 5100 (510002..510006).
--  3. Add cashboxes.gl_account_id and link each active cashbox to its own postable
--     sub-account under 1100 (110001..1100XX) so GL matches per-cashbox inventory.
--  4. Add payment_vouchers.expense_account_id so expenses post to their chosen COA
--     expense account (defaulting to 510001).
--  5. Update GL auto-posting functions to:
--     - resolve per-cashbox GL account (fallback to 1100),
--     - use expense_account_id on expense vouchers,
--     - support transfer_agent_commission (Dr 5200 / Cr 1420),
--     - auto-post driver_trip_advances (issue & settlement against 1300).

-- 1. Fix 141001 misclassification (only if child of 1410 and currently revenue)
update chart_of_accounts c
   set account_type = 'asset',
       normal_balance = 'debit'
  from chart_of_accounts p
 where c.parent_account_id = p.id
   and c.account_code = '141001'
   and p.account_code = '1410'
   and c.account_type = 'revenue';

-- 2. Add missing core accounts
insert into chart_of_accounts (company_id, account_code, account_name, account_type, normal_balance,
                               parent_account_id, is_postable, is_control_account)
select c.id, '3010', 'رأس المال', 'equity', 'credit',
       (select p.id from chart_of_accounts p where p.company_id = c.id and p.account_code = '3000'), true, false
  from companies c
 where not exists (select 1 from chart_of_accounts x where x.company_id = c.id
                    and (x.account_code = '3010' or x.account_name = 'رأس المال'));

insert into chart_of_accounts (company_id, account_code, account_name, account_type, normal_balance,
                               parent_account_id, is_postable, is_control_account)
select c.id, '5500', 'فروقات أسعار صرف', 'expense', 'debit',
       (select p.id from chart_of_accounts p where p.company_id = c.id and p.account_code = '5000'), true, false
  from companies c
 where not exists (select 1 from chart_of_accounts x where x.company_id = c.id
                    and (x.account_code = '5500' or x.account_name = 'فروقات أسعار صرف'));

-- Standard shipping expense sub-accounts under 5100
with sub_exp(code, name) as (
  values
    ('510002', 'وقود ومحروقات'),
    ('510003', 'صيانة سيارات ومعدات'),
    ('510004', 'إيجارات مقرات ومستودعات'),
    ('510005', 'كهرباء ومياه واتصالات'),
    ('510006', 'ضيافة ومستلزمات مكتبية')
)
insert into chart_of_accounts (company_id, account_code, account_name, account_type, normal_balance,
                               parent_account_id, is_postable, is_control_account)
select c.id, se.code, se.name, 'expense', 'debit',
       (select p.id from chart_of_accounts p where p.company_id = c.id and p.account_code = '5100'), true, false
  from companies c
  cross join sub_exp se
 where not exists (select 1 from chart_of_accounts x where x.company_id = c.id
                    and (x.account_code = se.code or x.account_name = se.name));

-- Map new GL keys
insert into gl_account_map (company_id, map_key, account_id)
select a.company_id, 'agent_commission_expense', a.id from chart_of_accounts a where a.account_code = '5200'
on conflict do nothing;

insert into gl_account_map (company_id, map_key, account_id)
select a.company_id, 'agent_commission_payable', a.id from chart_of_accounts a where a.account_code = '2200'
on conflict do nothing;

insert into gl_account_map (company_id, map_key, account_id)
select a.company_id, 'custody_advances', a.id from chart_of_accounts a where a.account_code = '1300'
on conflict do nothing;

insert into gl_account_map (company_id, map_key, account_id)
select a.company_id, 'fx_diff', a.id from chart_of_accounts a where a.account_code = '5500'
on conflict do nothing;

-- 3. Per-cashbox GL sub-accounts under 1100
alter table cashboxes
  add column if not exists gl_account_id uuid references chart_of_accounts(id);

do $$
declare
  cb record;
  v_parent uuid;
  v_seq int;
  v_code text;
  v_name text;
  v_acct uuid;
begin
  for cb in
    select id, company_id, code, name, currency_code
      from cashboxes
     where gl_account_id is null
     order by company_id, code
  loop
    select id into v_parent from chart_of_accounts
     where company_id = cb.company_id and account_code = '1100' limit 1;
    if v_parent is null then continue; end if;

    v_name := trim(cb.name) || ' (' || upper(cb.currency_code) || ')';
    select id into v_acct from chart_of_accounts
     where company_id = cb.company_id and account_name = v_name limit 1;

    if v_acct is null then
      select coalesce(max(
        case when account_code ~ '^1100[0-9]{2}$' then substring(account_code from 5)::int else 0 end
      ), 0) + 1
        into v_seq
        from chart_of_accounts
       where company_id = cb.company_id;
      v_code := '1100' || lpad(v_seq::text, 2, '0');

      insert into chart_of_accounts (company_id, account_code, account_name, account_type, normal_balance,
                                     parent_account_id, is_postable, is_control_account)
      values (cb.company_id, v_code, v_name, 'asset', 'debit', v_parent, true, false)
      returning id into v_acct;
    end if;

    update cashboxes set gl_account_id = v_acct where id = cb.id;
  end loop;
end $$;

create or replace function gl_resolve_cash_account(p_company uuid, p_cashbox_id uuid)
returns uuid
language plpgsql as $$
declare
  v_acct uuid;
begin
  if p_cashbox_id is not null then
    select gl_account_id into v_acct from cashboxes where id = p_cashbox_id;
    if v_acct is not null then return v_acct; end if;
  end if;
  select account_id into v_acct from gl_account_map where company_id = p_company and map_key = 'cash';
  return v_acct;
end;
$$;

-- 4. Expense account selection on payment_vouchers
alter table payment_vouchers
  add column if not exists expense_account_id uuid references chart_of_accounts(id);

-- 5a. Update gl_post_party_movement: support transfer_agent_commission + per-cashbox GL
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
  v_cashbox_id uuid;
  v_party_debit boolean;
begin
  select * into m from party_financial_movements where id = p_id;
  if not found then return null; end if;

  if m.movement_type = 'voucher_payment' and exists (select 1 from payment_vouchers pv where pv.id = m.voucher_id
          and pv.related_entity_type in ('expense', 'employee_advance')) then
    return null;
  end if;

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
    when 'transfer_principal_collected' then 'trust_hawala'
    when 'transfer_service_fee_collected' then 'revenue_transfer_fee'
    when 'transfer_agent_commission' then 'agent_commission_expense'
    when 'voucher_receipt' then 'cash'
    when 'voucher_payment' then 'cash'
    when 'shipment_discount' then 'shipment_discount'
    else null end;
  if v_counter_key is null then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('party_financial_movement', m.id, 'unsupported movement_type ' || m.movement_type);
    return null;
  end if;

  select account_id into v_party_acct from gl_account_map
   where company_id = v_company and map_key = 'control_' || m.party_type;

  if v_counter_key = 'cash' then
    if m.movement_type = 'voucher_receipt' and m.voucher_id is not null then
      select cashbox_id into v_cashbox_id from receipt_vouchers where id = m.voucher_id;
    elsif m.movement_type = 'voucher_payment' and m.voucher_id is not null then
      select cashbox_id into v_cashbox_id from payment_vouchers where id = m.voucher_id;
    end if;
    v_counter := gl_resolve_cash_account(v_company, v_cashbox_id);
  else
    select account_id into v_counter from gl_account_map
     where company_id = v_company and map_key = v_counter_key;
  end if;

  if v_party_acct is null or v_counter is null then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('party_financial_movement', m.id, 'missing account mapping for ' || m.party_type || ' / ' || v_counter_key);
    return null;
  end if;

  v_party_debit := m.direction in ('debit', 'inflow');
  if v_party_debit then
    return gl_emit_entry(v_company, m.branch_id, v_date, 'حركة ' || m.movement_type, 'party_financial_movement', m.id, p_reverse,
                         v_party_acct, v_counter, m.base_amount_usd, m.party_type, m.party_id, null, null);
  else
    return gl_emit_entry(v_company, m.branch_id, v_date, 'حركة ' || m.movement_type, 'party_financial_movement', m.id, p_reverse,
                         v_counter, v_party_acct, m.base_amount_usd, null, null, m.party_type, m.party_id);
  end if;
end;
$$;

-- 5b. Update gl_post_payment_voucher: use expense_account_id + per-cashbox GL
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
  if v.related_entity_type is null or v.related_entity_type not in ('expense', 'employee_advance') then return null; end if;

  select * into v_set from gl_auto_posting_settings where company_id = v.company_id;
  if not found or not v_set.enabled then return null; end if;
  v_date := (v.created_at at time zone 'Asia/Damascus')::date;
  if v_date < v_set.effective_from then return null; end if;

  if v.related_entity_type = 'expense' and v.expense_account_id is not null then
    v_debit := v.expense_account_id;
  else
    select account_id into v_debit from gl_account_map
     where company_id = v.company_id
       and map_key = case v.related_entity_type when 'employee_advance' then 'employee_advances' else 'expense_default' end;
  end if;
  v_cash := gl_resolve_cash_account(v.company_id, v.cashbox_id);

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

-- 5c. Update gl_post_receipt_voucher: per-cashbox GL
create or replace function gl_post_receipt_voucher(p_id uuid, p_reverse boolean default false)
returns uuid
language plpgsql as $$
declare
  v receipt_vouchers%rowtype;
  v_set gl_auto_posting_settings%rowtype;
  v_date date;
  v_adv uuid;
  v_cash uuid;
  v_emp uuid;
begin
  select * into v from receipt_vouchers where id = p_id;
  if not found then return null; end if;
  if v.related_entity_type is distinct from 'employee_advance_repayment' then return null; end if;

  select * into v_set from gl_auto_posting_settings where company_id = v.company_id;
  if not found or not v_set.enabled then return null; end if;
  v_date := (v.created_at at time zone 'Asia/Damascus')::date;
  if v_date < v_set.effective_from then return null; end if;

  select account_id into v_adv from gl_account_map where company_id = v.company_id and map_key = 'employee_advances';
  v_cash := gl_resolve_cash_account(v.company_id, v.cashbox_id);
  if v_adv is null or v_cash is null then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('receipt_voucher', v.id, 'missing account mapping for employee_advances/cash');
    return null;
  end if;
  select employee_id into v_emp from employee_advances where id = v.related_entity_id;
  return gl_emit_entry(v.company_id, v.branch_id, v_date, 'سداد سلفة موظف ' || v.voucher_no, 'receipt_voucher', v.id, p_reverse,
                       v_cash, v_adv, v.base_amount_usd, null, null, 'employee', v_emp);
end;
$$;

-- 5d. Update gl_post_salary_record: per-cashbox GL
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
  v_ded_linked numeric;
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
  v_cash := gl_resolve_cash_account(s.company_id, s.salary_cashbox_id);
  select account_id into v_adv from gl_account_map where company_id = s.company_id and map_key = 'employee_advances';
  if v_expense is null or v_cash is null or v_adv is null then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('salary_record', s.id, 'missing account mapping for salary');
    return null;
  end if;

  select coalesce(sum(sad.deducted_salary_amount), 0) into v_ded_linked
    from salary_advance_deductions sad
    join employee_advances ea on ea.id = sad.employee_advance_id
   where sad.salary_record_id = s.id and ea.payout_voucher_id is not null;

  v_paid_usd := round(coalesce(s.paid_amount, 0) * v_rate, 2);
  v_ded_usd := round(v_ded_linked * v_rate, 2);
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

-- 5e. Driver trip advances GL auto-posting (1300 عهد الورديات والسلف / Cashbox)
create or replace function gl_post_driver_trip_advance(p_id uuid, p_reverse boolean default false)
returns uuid
language plpgsql as $$
declare
  d driver_trip_advances%rowtype;
  v_company uuid;
  v_branch uuid;
  v_cashbox_id uuid;
  v_set gl_auto_posting_settings%rowtype;
  v_date date;
  v_custody uuid;
  v_cash uuid;
begin
  select * into d from driver_trip_advances where id = p_id;
  if not found then return null; end if;
  if coalesce(d.amount_usd, 0) <= 0 then return null; end if;

  if d.payment_voucher_id is not null then
    select company_id, branch_id, cashbox_id into v_company, v_branch, v_cashbox_id
      from payment_vouchers where id = d.payment_voucher_id;
  end if;
  if v_company is null then
    select c.id into v_company from companies c where c.is_active order by c.created_at limit 1;
  end if;

  select * into v_set from gl_auto_posting_settings where company_id = v_company;
  if not found or not v_set.enabled then return null; end if;
  v_date := (coalesce(d.created_at, now()) at time zone 'Asia/Damascus')::date;
  if v_date < v_set.effective_from then return null; end if;

  select account_id into v_custody from gl_account_map where company_id = v_company and map_key = 'custody_advances';
  v_cash := gl_resolve_cash_account(v_company, v_cashbox_id);
  if v_custody is null or v_cash is null then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('driver_trip_advance', d.id, 'missing account mapping for custody_advances/cash');
    return null;
  end if;

  return gl_emit_entry(v_company, v_branch, v_date, 'عهدة/سلفة سائق رحلة', 'driver_trip_advance', d.id, p_reverse,
                       v_custody, v_cash, d.amount_usd, 'driver', d.driver_id, null, null);
end;
$$;

create or replace function trg_gl_driver_trip_advance() returns trigger
language plpgsql as $$
begin
  begin
    if tg_op = 'INSERT' then
      perform gl_post_driver_trip_advance(new.id, false);
    elsif tg_op = 'UPDATE' and old.settled_at is null and new.settled_at is not null then
      perform gl_post_driver_trip_advance(new.id, true);
    end if;
  exception when others then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('driver_trip_advance', new.id, sqlerrm);
  end;
  return null;
end;
$$;

drop trigger if exists trg_gl_driver_trip_advance on driver_trip_advances;
create trigger trg_gl_driver_trip_advance
  after insert or update of settled_at on driver_trip_advances
  for each row execute function trg_gl_driver_trip_advance();
