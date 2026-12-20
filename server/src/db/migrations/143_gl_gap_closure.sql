-- 143: close the three accounting gaps left after 141/142.
--  1. voucher_payment (cash paid to a customer/agent/sender-receiver) is now posted:
--       Dr party control [party] / Cr cash.   (inverse rows on cancellation are skipped; the
--       original row is reversed through the is_reversal update, like every other movement.)
--  2. Cash repayment of an employee advance (receipt voucher related_entity_type
--     employee_advance_repayment): Dr cash / Cr employee advances [employee].
--  3. Salary posting only recovers (credits 1350 for) advances that were really paid out through a
--     cashbox (payout_voucher_id). Legacy advances taken before 142 never debited 1350, so their
--     deduction only reduces the cash paid; booking it against 1350 would leave a false credit.
-- Additive: replaces functions and adds one trigger. No DROP TABLE/DELETE/TRUNCATE.
-- ROLLBACK (manual): re-run the function bodies from 141; drop trigger trg_gl_receipt_voucher on receipt_vouchers.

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

  -- voucher_payment: the inverse row written on cancellation is skipped (the original row is
  -- reversed through the is_reversal update), and vouchers that are posted by their own trigger
  -- (expenses, employee advances) are not posted a second time here.
  if m.movement_type = 'voucher_payment' then
    if m.reversal_of_movement_id is not null then return null; end if;
    if exists (select 1 from payment_vouchers pv where pv.id = m.voucher_id
                and pv.related_entity_type in ('expense', 'employee_advance')) then return null; end if;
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
    when 'voucher_receipt' then 'cash'
    when 'voucher_payment' then 'cash'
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

  -- A payment out of the cashbox to a party is always Dr party control / Cr cash.
  v_party_debit := m.direction in ('debit', 'inflow') or m.movement_type = 'voucher_payment';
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

-- 2. Receipt vouchers: employee advance repayments in cash.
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
  select account_id into v_cash from gl_account_map where company_id = v.company_id and map_key = 'cash';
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

create or replace function trg_gl_receipt_voucher() returns trigger
language plpgsql as $$
begin
  begin
    if new.status = 'confirmed' and (tg_op = 'INSERT' or old.status is distinct from 'confirmed') then
      perform gl_post_receipt_voucher(new.id, false);
    elsif tg_op = 'UPDATE' and old.status = 'confirmed' and new.status = 'cancelled' then
      perform gl_post_receipt_voucher(new.id, true);
    end if;
  exception when others then
    insert into gl_posting_failures (source_type, source_id, error)
    values ('receipt_voucher', new.id, sqlerrm);
  end;
  return null;
end;
$$;

drop trigger if exists trg_gl_receipt_voucher on receipt_vouchers;
create trigger trg_gl_receipt_voucher
  after insert or update of status on receipt_vouchers
  for each row execute function trg_gl_receipt_voucher();

-- 3. Salary posting: only advances paid out through a cashbox are recovered against 1350.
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
  select account_id into v_cash from gl_account_map where company_id = s.company_id and map_key = 'cash';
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
