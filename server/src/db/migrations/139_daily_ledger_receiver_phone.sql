-- هاتف المستلم في دفتر الشحن اليومي. يُخزَّن بصيغة دولية (+963…) وتُطبَّعه الواجهة والخادم.
-- إضافة عمود فقط (بدون تعديل بيانات موجودة).
alter table daily_ledger_rows
  add column if not exists receiver_phone text not null default '';
