-- Employee advances are now paid out of a cashbox: a confirmed payment voucher
-- (related_entity_type = 'employee_advance') moves the cash, and the GL posting
-- (migration 141) books Dr «سلف الموظفين» / Cr cash against the employee.
-- Advances created before this migration have no payout link (they were never
-- taken out of a cashbox by the system) and are left untouched.
--
-- Additive and idempotent. No DROP/TRUNCATE/DELETE.
-- ROLLBACK (manual): alter table employee_advances drop column if exists payout_voucher_id,
--                    drop column if exists payout_cashbox_id;

alter table employee_advances
  add column if not exists payout_voucher_id uuid references payment_vouchers(id),
  add column if not exists payout_cashbox_id uuid references cashboxes(id);

create index if not exists idx_employee_advances_payout_voucher
  on employee_advances(payout_voucher_id) where payout_voucher_id is not null;
