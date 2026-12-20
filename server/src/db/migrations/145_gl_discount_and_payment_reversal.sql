-- 145: two fixes found on production the day after 143/144.
--  1. Cancelling a payment voucher writes an inverse movement row (is_reversal = true, direction
--     flipped); it does NOT update the original row. 143 skipped those inverse rows, so a cancelled
--     voucher_payment stayed posted. They are now posted like every other movement (this reverses it).
--  2. shipment_discount (حسم شحنة بسبب ضرر, credit to the agent) was unsupported: Dr expense 5410
--     «خصومات وتعويضات شحنات» / Cr agent control. Its reversal row works the same way.
--  3. gl_post_payment_voucher let vouchers with a NULL related_entity_type through (SQL NULL NOT IN),
--     double-booking plain party payments as expenses; fixed (the one such prod entry was already
--     reversed together with its voucher, net zero).
-- Then the rows that were missed since 2026-12-20 are posted through the same function (idempotent).
-- Additive; no DROP/TRUNCATE/DELETE.

insert into chart_of_accounts (company_id, account_code, account_name, account_type, normal_balance,
                               parent_account_id, is_postable, is_control_account)
select c.id, '5410', 'خصومات وتعويضات شحنات', 'expense', 'debit',
       (select p.id from chart_of_accounts p where p.company_id = c.id and p.account_code = '5000'), true, false
from companies c
where not exists (select 1 from chart_of_accounts x where x.company_id = c.id
                   and (x.account_code = '5410' or x.account_name = 'خصومات وتعويضات شحنات'));

insert into gl_account_map (company_id, map_key, account_id)
select a.company_id, 'shipment_discount', a.id from chart_of_accounts a
where a.account_code = '5410'
on conflict do nothing;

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

  -- Vouchers posted by their own trigger (expenses, employee advances) are not posted a second time here.
  -- The inverse row the app writes when a voucher is cancelled is posted like any other movement
  -- (direction flipped), which is what reverses the original entry.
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

-- 3. NULL-safe guard in the voucher poster (see comment inside).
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
  -- NULL-safe: a voucher with no related_entity_type (plain payment to a party) is posted via its
  -- party movement, not here. (`null not in (...)` is NULL, which let these through in 141.)
  if v.related_entity_type is null or v.related_entity_type not in ('expense', 'employee_advance') then return null; end if;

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

-- Post what was missed (the function skips anything already posted and anything before effective_from).
select gl_post_party_movement(id, false)
  from party_financial_movements m
 where m.created_at >= '2026-12-20'
   and (m.movement_type = 'shipment_discount'
        or (m.movement_type = 'voucher_payment' and m.reversal_of_movement_id is not null))
   and not exists (select 1 from journal_entries j
                    where j.source_type = 'auto_system' and j.source_reference_type = 'party_financial_movement'
                      and j.source_reference_id = m.id)
 order by m.created_at;
