import type Stripe from 'stripe'
import type { InvoiceDocument } from '../../shared/invoice-document.ts'
import type { InAppBillingContext } from './stripe_in_app.ts'
import { BILLING_COUNTRIES } from '../../shared/billing-profile.ts'
import { stripeAmountToMajorUnits } from '../../shared/stripe-amount.ts'
import { simpleError } from './hono.ts'

const MAX_INTL_CACHE_SIZE = 64

class BoundedFormatterCache<V> {
  private readonly map = new Map<string, V>()
  private lastKey: string | undefined
  private lastValue: V | undefined

  constructor(private readonly maxSize: number) {}

  getOrCreate(key: string, create: () => V): V {
    if (this.lastKey === key && this.lastValue !== undefined)
      return this.lastValue

    const existing = this.map.get(key)
    if (existing !== undefined) {
      this.map.delete(key)
      this.map.set(key, existing)
      this.lastKey = key
      this.lastValue = existing
      return existing
    }

    const created = create()
    if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey)
        if (this.lastKey === oldestKey) {
          this.lastKey = undefined
          this.lastValue = undefined
        }
      }
    }
    this.map.set(key, created)
    this.lastKey = key
    this.lastValue = created
    return created
  }
}

const currencyFormatters = new BoundedFormatterCache<Intl.NumberFormat>(MAX_INTL_CACHE_SIZE)
const dateTimeFormatters = new BoundedFormatterCache<Intl.DateTimeFormat>(MAX_INTL_CACHE_SIZE)
const displayNamesFormatters = new BoundedFormatterCache<Intl.DisplayNames>(MAX_INTL_CACHE_SIZE)

function getCurrencyFormatter(currency: string) {
  const code = currency.toUpperCase()
  return currencyFormatters.getOrCreate(
    code,
    () => new Intl.NumberFormat('en-US', { style: 'currency', currency: code, currencyDisplay: 'symbol', maximumFractionDigits: 8 }),
  )
}

function getDateFormatter(month: 'long' | 'short') {
  return dateTimeFormatters.getOrCreate(
    month,
    () => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month, day: 'numeric' }),
  )
}

function getRegionDisplayNames() {
  return displayNamesFormatters.getOrCreate('en:region', () => new Intl.DisplayNames(['en'], { type: 'region' }))
}

function date(seconds: number) {
  const value = new Date(seconds * 1000)
  if (Number.isNaN(value.getTime()))
    return value.toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' })
  return getDateFormatter('long').format(value)
}

function address(value: Stripe.Address | null | undefined): string[] {
  if (!value)
    return []
  return [value.line1, value.line2, [value.postal_code, value.city, value.state].filter(Boolean).join(' '), value.country ? getRegionDisplayNames().of(value.country) : null].filter((line): line is string => !!line)
}

type Money = (amount: number) => string

function taxPercentage(rate: Stripe.TaxRate | undefined) {
  return rate?.rate_type === 'flat_amount' ? null : rate?.effective_percentage ?? rate?.percentage
}

function taxLabel(tax: NonNullable<Stripe.Invoice['total_taxes']>[number], rate: Stripe.TaxRate | undefined, money: Money) {
  const percentage = taxPercentage(rate)
  const taxableAmount = tax.taxable_amount == null ? '' : ` on ${money(tax.taxable_amount)}`
  const percentageLabel = percentage == null ? '' : `(${percentage}%${taxableAmount})`
  return [rate?.display_name ?? 'Tax', percentageLabel, tax.tax_behavior === 'inclusive' ? '(included)' : ''].filter(Boolean).join(' ')
}

function paymentTotals(invoice: Stripe.Invoice, money: Money): InvoiceDocument['totals'] {
  const totals: InvoiceDocument['totals'] = []
  if (invoice.starting_balance)
    totals.push({ label: 'Starting customer balance', amount: money(invoice.starting_balance) })
  if (invoice.pre_payment_credit_notes_amount || invoice.post_payment_credit_notes_amount)
    totals.push({ label: 'Credit notes', amount: money(-(invoice.pre_payment_credit_notes_amount + invoice.post_payment_credit_notes_amount)) })
  totals.push({ label: 'Amount due', amount: money(invoice.amount_due), strong: true })
  if (invoice.amount_paid || invoice.status === 'paid')
    totals.push({ label: 'Amount paid', amount: money(invoice.amount_paid) })
  if (invoice.amount_overpaid)
    totals.push({ label: 'Amount overpaid', amount: money(invoice.amount_overpaid) })
  if (invoice.amount_remaining !== invoice.amount_due)
    totals.push({ label: 'Amount remaining', amount: money(invoice.amount_remaining), strong: true })
  return totals
}

function invoiceTotals(invoice: Stripe.Invoice, rates: Map<string, Stripe.TaxRate>, money: Money): InvoiceDocument['totals'] {
  const totals: InvoiceDocument['totals'] = [{ label: 'Subtotal', amount: money(invoice.subtotal) }]
  for (const discount of invoice.total_discount_amounts ?? [])
    totals.push({ label: 'Discount', amount: money(-discount.amount) })
  for (const credit of invoice.total_pretax_credit_amounts ?? []) {
    if (credit.type !== 'discount')
      totals.push({ label: 'Pre-tax credit', amount: money(-credit.amount) })
  }
  if (invoice.total_excluding_tax != null && invoice.total_taxes?.length)
    totals.push({ label: 'Total excluding tax', amount: money(invoice.total_excluding_tax) })
  for (const tax of invoice.total_taxes ?? []) {
    const rate = rates.get(tax.tax_rate_details?.tax_rate ?? '')
    totals.push({ label: taxLabel(tax, rate, money), amount: money(tax.amount) })
  }
  if (invoice.amount_shipping)
    totals.push({ label: 'Shipping', amount: money(invoice.amount_shipping) })
  totals.push({ label: 'Total', amount: money(invoice.total) })
  return [...totals, ...paymentTotals(invoice, money)]
}

function invoiceNotes(invoice: Stripe.Invoice) {
  const notes = [invoice.footer].filter((line): line is string => !!line)
  if (invoice.customer_tax_exempt === 'reverse' || invoice.total_taxes?.some(tax => tax.taxability_reason === 'reverse_charge'))
    notes.push('Tax to be paid on reverse charge basis.')
  if (invoice.customer_tax_exempt === 'exempt')
    notes.push('Customer is tax exempt.')
  return notes
}

function invoiceSummary(invoice: Stripe.Invoice, money: Money) {
  if (invoice.status === 'paid') {
    const paidDate = invoice.status_transitions.paid_at ? ` ${date(invoice.status_transitions.paid_at)}` : ''
    return `${money(invoice.amount_paid)} paid${paidDate}`
  }
  if (invoice.status === 'void')
    return 'Void'
  if (invoice.status === 'uncollectible')
    return 'Uncollectible'
  const dueDate = invoice.due_date ? ` ${date(invoice.due_date)}` : ''
  return `${money(invoice.amount_remaining)} due${dueDate}`
}

function taxIdLabel(tax: { type: string, value?: string | null }) {
  const label = tax.type === 'eu_vat' ? `${tax.value?.slice(0, 2)} VAT` : tax.type.toUpperCase().replaceAll('_', ' ')
  return `${label} ${tax.value}`
}

function invoiceSeller(invoice: Stripe.Invoice, account: Stripe.Account, taxIds: Stripe.TaxId[]) {
  return [
    invoice.account_name ?? account.business_profile?.name ?? '',
    account.company?.name !== invoice.account_name ? account.company?.name ?? '' : '',
    ...address(account.company?.address ?? account.business_profile?.support_address),
    account.business_profile?.support_email ?? '',
    ...taxIds.map(taxIdLabel),
  ].filter(Boolean)
}

function invoiceLine(line: Stripe.InvoiceLineItem, rates: Map<string, Stripe.TaxRate>, money: Money): InvoiceDocument['lines'][number] {
  const period = line.period
    ? getDateFormatter('short').formatRange(new Date(line.period.start * 1000), new Date(line.period.end * 1000)).split('–').map(part => part.trim()).join('–')
    : ''
  return {
    description: line.description ?? 'Subscription',
    period,
    quantity: line.quantity == null ? '' : String(line.quantity),
    unitPrice: line.pricing?.unit_amount_decimal != null ? money(Number(line.pricing.unit_amount_decimal)) : '',
    amount: money(line.amount),
    tax: (line.taxes ?? []).map((tax) => {
      const percentage = taxPercentage(rates.get(tax.tax_rate_details?.tax_rate ?? ''))
      if (percentage == null)
        return money(tax.amount)
      const inclusive = tax.tax_behavior === 'inclusive' ? ' (incl.)' : ''
      return `${percentage}%${inclusive}`
    }).join('\n'),
  }
}

export function buildInvoiceDocument(invoice: Stripe.Invoice, account: Stripe.Account, lines: Stripe.InvoiceLineItem[], taxIds: Stripe.TaxId[], rates: Map<string, Stripe.TaxRate>): InvoiceDocument {
  if (!invoice.number || !invoice.status || invoice.status === 'draft')
    throw simpleError('invoice_not_finalized', 'The invoice is not finalized')
  const formatter = getCurrencyFormatter(invoice.currency)
  const money: Money = amount => formatter.format(stripeAmountToMajorUnits(amount, invoice.currency))
  return {
    number: invoice.number,
    issued: date(invoice.effective_at ?? invoice.status_transitions.finalized_at ?? invoice.created),
    due: invoice.due_date ? date(invoice.due_date) : null,
    status: invoice.status,
    summary: invoiceSummary(invoice, money),
    seller: invoiceSeller(invoice, account, taxIds),
    customer: [invoice.customer_name ?? '', ...address(invoice.customer_address), invoice.customer_email ?? '', ...invoice.customer_tax_ids?.map(taxIdLabel) ?? []].filter(Boolean),
    fields: invoice.custom_fields ?? [],
    description: invoice.description,
    lines: lines.map(line => invoiceLine(line, rates, money)),
    totals: invoiceTotals(invoice, rates, money),
    notes: invoiceNotes(invoice),
  }
}

type InvoiceTaxId = NonNullable<Stripe.Invoice['customer_tax_ids']>[number]

function taxCountry(taxId: InvoiceTaxId) {
  if (taxId.type === 'eu_vat') {
    const prefix = taxId.value?.trim().slice(0, 2).toUpperCase()
    // Stripe's EU VAT type also covers EL (Greece) and XI (Northern Ireland).
    // https://docs.stripe.com/tax/invoicing/tax-ids
    if (prefix === 'EL')
      return 'GR'
    if (prefix === 'XI')
      return 'GB'
    return prefix && 'AT BE BG HR CY CZ DE DK EE ES FI FR GR HU IE IT LT LU LV MT NL PL PT RO SE SI SK'.split(' ').includes(prefix) ? prefix : null
  }
  const prefix = taxId.type.split('_')[0].toUpperCase()
  return BILLING_COUNTRIES.includes(prefix) ? prefix : null
}

function sameTaxJurisdiction(left: InvoiceTaxId, right: InvoiceTaxId) {
  const country = taxCountry(left)
  return !!country && left.type === right.type && country === taxCountry(right)
}

export function applySavedInvoiceDetails(invoice: Stripe.Invoice, customer: Stripe.Customer, savedTaxIds: InvoiceTaxId[]): Stripe.Invoice {
  const issuedCountry = invoice.customer_address?.country?.toUpperCase()
  const canUpdateAddress = !!issuedCountry && !!customer.address?.line1 && customer.address.country?.toUpperCase() === issuedCountry
  const issuedTaxIds = invoice.customer_tax_ids ?? []
  // Keep an issued ID unless a single replacement has the same tax type/country.
  // In particular, a removed ID or a changed billing country cannot rewrite history.
  const customerTaxIds = issuedTaxIds.length
    ? issuedTaxIds.map((issued) => {
        const candidates = savedTaxIds.filter(saved => sameTaxJurisdiction(issued, saved))
        if (candidates.some(saved => saved.value === issued.value))
          return issued
        const issuedInJurisdiction = issuedTaxIds.filter(other => sameTaxJurisdiction(issued, other))
        return candidates.length === 1 && issuedInJurisdiction.length === 1 ? candidates[0] : issued
      })
    : savedTaxIds.filter(saved => !!issuedCountry && taxCountry(saved) === issuedCountry)
  return {
    ...invoice,
    customer_name: customer.name?.trim() || invoice.customer_name,
    customer_address: canUpdateAddress && customer.address ? customer.address : invoice.customer_address,
    customer_tax_ids: customerTaxIds,
  }
}

async function loadDocumentInvoice(ctx: InAppBillingContext, invoice: Stripe.Invoice): Promise<Stripe.Invoice> {
  const customer = await ctx.stripe.customers.retrieve(ctx.customerId)
  if (customer.deleted)
    return invoice
  const customerTaxIds: InvoiceTaxId[] = []
  for await (const taxId of ctx.stripe.customers.listTaxIds(ctx.customerId, { limit: 100 })) {
    if (customerTaxIds.length >= 100)
      throw simpleError('too_many_billing_tax_ids', 'Contact support to download this invoice')
    customerTaxIds.push({ type: taxId.type, value: taxId.value })
  }
  return applySavedInvoiceDetails(invoice, customer, customerTaxIds)
}

async function loadInvoiceLinesAndExtraRates(ctx: InAppBillingContext, invoiceId: string, knownRateIds: Set<string>) {
  const lines: Stripe.InvoiceLineItem[] = []
  for await (const line of ctx.stripe.invoices.listLineItems(invoiceId, { limit: 100 })) {
    if (lines.length >= 1000)
      throw simpleError('invoice_too_large', 'Contact support to download this invoice')
    lines.push(line)
  }
  const extraRateIds = [...new Set(
    lines
      .flatMap(line => line.taxes ?? [])
      .map(tax => tax.tax_rate_details?.tax_rate)
      .filter((id): id is string => !!id && !knownRateIds.has(id)),
  )]
  const extraRates = extraRateIds.length
    ? await Promise.all(extraRateIds.map(id => ctx.stripe.taxRates.retrieve(id)))
    : []
  return { lines, extraRates }
}

export async function getInvoiceDocument(ctx: InAppBillingContext, invoiceId: unknown): Promise<InvoiceDocument> {
  if (typeof invoiceId !== 'string' || !/^in_[a-zA-Z0-9]+$/.test(invoiceId))
    throw simpleError('invalid_invoice', 'Invalid invoice')
  const invoice = await ctx.stripe.invoices.retrieve(invoiceId)
  const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id
  // Resolve the Stripe account from the authorized org, then check ownership before reading more data.
  if (customerId !== ctx.customerId)
    throw simpleError('not_authorized', 'Not authorized')
  if (!invoice.number || invoice.status === 'draft')
    throw simpleError('invoice_not_finalized', 'The invoice is not finalized')
  if (invoice.issuer?.type === 'account' || invoice.on_behalf_of)
    throw simpleError('unsupported_invoice_issuer', 'This invoice has a different issuer')
  const invoiceTaxRateIds = new Set(
    (invoice.total_taxes ?? [])
      .map(tax => tax.tax_rate_details?.tax_rate)
      .filter((id): id is string => !!id),
  )
  const [documentInvoice, { lines, extraRates }, account, taxIds, invoiceRates] = await Promise.all([
    loadDocumentInvoice(ctx, invoice),
    loadInvoiceLinesAndExtraRates(ctx, invoiceId, invoiceTaxRateIds),
    ctx.stripe.accounts.retrieve(null),
    Promise.all((invoice.account_tax_ids ?? []).map(tax => typeof tax === 'string' ? ctx.stripe.taxIds.retrieve(tax) : tax)),
    Promise.all([...invoiceTaxRateIds].map(id => ctx.stripe.taxRates.retrieve(id))),
  ])
  const rates = [...invoiceRates, ...extraRates]
  return buildInvoiceDocument(documentInvoice, account, lines, taxIds.filter((tax): tax is Stripe.TaxId => !tax.deleted), new Map(rates.map(rate => [rate.id, rate])))
}
