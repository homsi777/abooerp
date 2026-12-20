-- Suppliers (الموردون).
-- Additive and idempotent. No DROP/TRUNCATE/DELETE. Supplier balances are NOT
-- stored: they are derived from journal_entry_lines (party_type='supplier',
-- party_id = suppliers.id) against control account 2100 «ذمم الموردين»
-- (seeded in migration 121).
--
-- ROLLBACK (manual, not auto-applied):
--   drop table if exists suppliers;   -- only if no journal line references a supplier id

create table if not exists suppliers (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  name text not null,
  phone text,
  address text,
  notes text,
  is_active boolean not null default true,
  created_by_user_id uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint suppliers_name_not_blank check (length(btrim(name)) > 0)
);

-- One active supplier per name (case-insensitive) per company; deactivated
-- suppliers do not block reusing the name.
create unique index if not exists uq_suppliers_company_name_active
  on suppliers (company_id, lower(btrim(name))) where is_active;

create index if not exists idx_suppliers_company on suppliers (company_id, is_active);
