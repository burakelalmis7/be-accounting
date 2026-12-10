-- Supplier invoice numbers only identify an invoice within that supplier.
alter table public.invoices drop constraint if exists invoices_company_id_kind_number_key;
create unique index if not exists invoices_issued_number_key
  on public.invoices(company_id, number) where kind = 'issued';
create unique index if not exists invoices_received_number_key
  on public.invoices(company_id, counterparty_id, number) nulls not distinct where kind = 'received';

create or replace function public.save_issued_invoice(
  p_invoice jsonb, p_expected_version integer, p_idempotency_key uuid
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_company uuid := (p_invoice->>'companyId')::uuid;
  v_invoice_id uuid := (p_invoice->>'id')::uuid;
  v_counterparty uuid := nullif(p_invoice->>'counterpartyId', '')::uuid;
  v_issue_date date := (p_invoice->>'issueDate')::date;
  v_tx_id uuid;
  v_existing public.audit_log;
  v_invoice public.invoices;
  v_transaction public.transactions;
  v_number text;
  v_settings public.settings;
  v_sequence integer;
  v_format text;
  v_prefix text;
  v_year text;
  v_digits text;
  v_is_update boolean;
  v_auto_number boolean;
  v_invoice_data jsonb;
  v_result jsonb;
begin
  if not (select private.is_company_member(v_company)) then raise exception 'FORBIDDEN'; end if;

  -- Serializes allocation and retries for this company's outgoing invoices.
  select * into v_settings from public.settings where company_id = v_company for update;
  if not found then raise exception 'SETTINGS_MISSING'; end if;
  select * into v_existing from public.audit_log
    where company_id = v_company and operation = 'save_issued_invoice' and idempotency_key = p_idempotency_key;
  if found then return v_existing.details; end if;

  if v_issue_date is null then raise exception 'ISSUE_DATE_REQUIRED'; end if;
  if coalesce(p_invoice->>'status', '') not in ('unpaid', 'paid', 'partial', 'cancelled') then
    raise exception 'FINAL_INVOICE_STATUS_REQUIRED';
  end if;

  select * into v_invoice from public.invoices
    where id = v_invoice_id and company_id = v_company and kind = 'issued' for update;
  v_is_update := found;
  if p_expected_version is distinct from v_invoice.version then raise exception 'VERSION_CONFLICT'; end if;

  v_auto_number := not v_is_update and not coalesce((p_invoice->>'historical')::boolean, false);
  if v_auto_number then
    v_sequence := greatest(coalesce((v_settings.data #>> '{invoice,nextNumber}')::integer, 1), 1);
    v_format := coalesce(v_settings.data #>> '{invoice,numberingFormat}', 'plain');
    v_prefix := coalesce(v_settings.data #>> '{invoice,prefix}', '');
    v_year := to_char(v_issue_date, 'YYYY');
    loop
      v_digits := lpad(v_sequence::text, greatest(4, length(v_sequence::text)), '0');
      v_number := case v_format
        when 'year-seq' then v_year || '-' || v_digits
        when 'prefix-year-seq' then coalesce(nullif(v_prefix, ''), 'RE') || '-' || v_year || '-' || v_digits
        else v_prefix || v_digits
      end;
      exit when not exists (
        select 1 from public.invoices where company_id = v_company and kind = 'issued' and number = v_number
      );
      v_sequence := v_sequence + 1;
    end loop;
  else
    v_number := coalesce(nullif(btrim(p_invoice->>'number'), ''), nullif(btrim(p_invoice->>'invoiceNumber'), ''));
    if v_number is null then raise exception 'INVOICE_NUMBER_REQUIRED'; end if;
  end if;

  v_tx_id := coalesce(v_invoice.linked_transaction_id, gen_random_uuid());
  v_invoice_data := (p_invoice - 'companyId' - 'version' - 'idempotencyKey' - 'historical') ||
    jsonb_build_object(
      'number', v_number, 'invoiceNumber', v_number, 'linkedTransactionId', v_tx_id,
      'deferNumber', false,
      'documentMeta', coalesce(p_invoice->'documentMeta', '{}'::jsonb) ||
        jsonb_build_object('pdfFileNameSuggestion', 'Rechnung_' || v_number || '.pdf')
    );

  if v_is_update then
    update public.invoices set number = v_number, issue_date = v_issue_date,
      counterparty_id = v_counterparty, linked_transaction_id = v_tx_id, status = p_invoice->>'status',
      data = v_invoice_data, idempotency_key = p_idempotency_key
    where id = v_invoice_id and company_id = v_company
    returning * into v_invoice;
  else
    insert into public.invoices(id, company_id, kind, number, issue_date, counterparty_id,
      linked_transaction_id, status, data, idempotency_key)
    values(v_invoice_id, v_company, 'issued', v_number, v_issue_date, v_counterparty,
      v_tx_id, p_invoice->>'status', v_invoice_data, p_idempotency_key)
    returning * into v_invoice;
  end if;

  if v_auto_number then
    update public.settings set data = jsonb_set(data, '{invoice}',
      coalesce(data->'invoice', '{}'::jsonb) || jsonb_build_object('nextNumber', v_sequence + 1))
    where company_id = v_company;
  end if;

  insert into public.transactions(id, company_id, date, type, counterparty_id, invoice_id,
    invoice_ref, net_amount, vat_amount, gross_amount, data)
  values(v_tx_id, v_company, v_issue_date, 'income', v_counterparty, v_invoice_id, v_number,
    coalesce((p_invoice->>'subtotalNet')::numeric, 0), coalesce((p_invoice->>'totalVat')::numeric, 0),
    coalesce((p_invoice->>'totalGross')::numeric, 0),
    jsonb_build_object(
      'id', v_tx_id, 'date', v_issue_date, 'type', 'income', 'category', 'Rechnungsumsatz',
      'description', coalesce(p_invoice #>> '{lineItems,0,description}', 'Rechnung ' || v_number),
      'counterpartyId', v_counterparty, 'netAmount', p_invoice->'subtotalNet',
      'vatAmount', p_invoice->'totalVat', 'grossAmount', p_invoice->'totalGross', 'invoiceRef', v_number,
      'vatTreatment', p_invoice->>'vatTreatment', 'paymentStatus', case p_invoice->>'status'
        when 'paid' then 'paid' when 'partial' then 'partial' else 'unpaid' end,
      'deductible', true, 'currency', coalesce(p_invoice->>'currency', 'EUR')
    ))
  on conflict (id) do update set date = excluded.date, counterparty_id = excluded.counterparty_id,
    invoice_id = excluded.invoice_id, invoice_ref = excluded.invoice_ref, net_amount = excluded.net_amount,
    vat_amount = excluded.vat_amount, gross_amount = excluded.gross_amount,
    data = transactions.data || excluded.data
  returning * into v_transaction;

  v_result := jsonb_build_object('invoice', to_jsonb(v_invoice), 'transactionId', v_tx_id,
    'transaction', to_jsonb(v_transaction));
  insert into public.audit_log(company_id, actor_id, operation, idempotency_key, entity_id, details)
  values(v_company, (select auth.uid()), 'save_issued_invoice', p_idempotency_key, v_invoice_id, v_result);
  return v_result;
end $$;
