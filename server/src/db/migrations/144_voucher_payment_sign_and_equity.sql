-- 144: (1) a cash payment to a customer/agent/sender-receiver INCREASES what the party owes the
--          company (debit), exactly like the GL posts it (Dr party control / Cr cash). The app
--          stored it as direction 'outflow', which every statement counts as a credit, so the
--          party balance was understated. New rows are now written with direction 'debit'
--          (financeRepository); this fixes the 4 existing rows (June 2026, 31.50 USD in total).
--      (2) equity account 3100 «أرباح مرحّلة» to carry the opening balance entry.
-- Idempotent; no DROP/TRUNCATE; the UPDATE is restricted to voucher_payment rows still on 'outflow'.
-- ROLLBACK (manual): update party_financial_movements set direction='outflow'
--                    where movement_type='voucher_payment' and direction='debit' and created_at < '2026-12-20';

update party_financial_movements
   set direction = 'debit'
 where movement_type = 'voucher_payment'
   and direction = 'outflow'
   and created_at < '2026-12-20'
   and coalesce(is_reversal, false) = false
   and reversal_of_movement_id is null;

insert into chart_of_accounts (company_id, account_code, account_name, account_type, normal_balance,
                               parent_account_id, is_postable, is_control_account)
select p.company_id, '3100', 'أرباح مرحّلة', 'equity', 'credit', p.id, true, false
from chart_of_accounts p
where p.account_code = '3000'
  and not exists (select 1 from chart_of_accounts x
                   where x.company_id = p.company_id and (x.account_code = '3100' or x.account_name = 'أرباح مرحّلة'));
