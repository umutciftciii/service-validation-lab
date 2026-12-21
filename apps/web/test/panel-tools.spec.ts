import { describe, expect, it } from 'vitest';
import type { CustomerServiceRequest, PackagePurchase, ShowcaseProviderLead } from '../lib/api';
import { toCsv } from '../lib/csv';
import { customerAlerts, providerAlerts } from '../lib/panel-alerts';
import { matchesSearch, PANEL_SEARCH_MAX, readSearchTerm } from '../lib/panel-search';
import { filterPurchases, purchaseFilterQuery, readPurchaseFilter } from '../lib/purchase-filter';
import type { ProviderIncident } from '../lib/provider-incidents';

/** U-11: the parts behind the panel search, the bell, the purchase filter and the download. */

describe('panel search', () => {
  it('ignores case, Turkish marks and word order, and wants every word', () => {
    expect(matchesSearch('cekmekoy KLİMA', ['Klima bakımı', 'İstanbul', 'Çekmeköy'])).toBe(true);
    expect(matchesSearch('ısı', ['ISI yalıtımı'])).toBe(true);
    expect(matchesSearch('klima ankara', ['Klima bakımı', 'İstanbul'])).toBe(false);
    expect(matchesSearch('   ', ['Klima'])).toBe(false);
    expect(matchesSearch('null', [null, undefined])).toBe(false);
  });

  it('reads one bounded term from the address', () => {
    expect(readSearchTerm(['  a \n b ', 'c'])).toBe('a b');
    expect(readSearchTerm(undefined)).toBe('');
    expect(readSearchTerm('x'.repeat(500))).toHaveLength(PANEL_SEARCH_MAX);
  });
});

describe('the bell', () => {
  const request = (over: Partial<CustomerServiceRequest>) =>
    ({ id: 'r1', status: 'APPROVED', offersCount: 0, category: { name: 'Klima' }, ...over }) as CustomerServiceRequest;

  it('lists only what waits on the customer', () => {
    const alerts = customerAlerts({
      unreadMessages: 2,
      requests: [
        request({ offersCount: 3 }),
        // Decided: its offers no longer wait on anybody.
        request({ id: 'r2', status: 'MATCHED', offersCount: 2 }),
        request({ id: 'r3', status: 'SUBMITTED', awaitingPhoneVerification: true }),
      ],
    });
    expect(alerts.map((alert) => [alert.key, alert.count, alert.href])).toEqual([
      ['messages', 2, '/mesajlar'],
      ['offers', 1, '/requests/r1/offers'],
      ['phone', 1, '/requests/my'],
    ]);
    expect(customerAlerts({ unreadMessages: null, requests: null })).toEqual([]);
  });

  it('counts the offers that wait for a decision, not those of a match that failed', () => {
    const offers = (over: Partial<CustomerServiceRequest>) =>
      customerAlerts({ unreadMessages: 0, requests: [request(over)] }).map((alert) => alert.text);
    // Reopened after a service issue: the failed match keeps its offer as history.
    expect(offers({ offersCount: 1, pendingOffersCount: 0 })).toEqual([]);
    expect(offers({ offersCount: 3, pendingOffersCount: 1 })).toEqual(['Klima talebiniz 1 teklif aldı']);
  });

  it('asks the vitrin question only until it is answered', () => {
    const lead = { id: 'l1', status: 'BREACHED', fallbackAskedAt: '2026-10-01', fallbackDecision: null };
    const ask = (over: object) =>
      customerAlerts({ unreadMessages: 0, requests: [request({ showcaseLead: { ...lead, ...over } as never })] });
    expect(ask({}).map((alert) => alert.href)).toEqual(['/requests/r1/vitrin-karar']);
    expect(ask({ fallbackDecision: 'KEEP_CLOSED' })).toEqual([]);
  });

  it('lists open leads and answerable incidents for a business, and messages without one', () => {
    const leads = [
      { status: 'OPEN', request: {} },
      { status: 'OPEN', request: { matchEnded: true } },
      { status: 'ANSWERED', request: {} },
    ] as ShowcaseProviderLead[];
    const incidents = [{ canRespond: true }, { canRespond: false }] as ProviderIncident[];
    expect(providerAlerts({ providerId: 'p1', unreadMessages: 0, leads, incidents }).map((a) => [a.key, a.count])).toEqual([
      ['leads', 1],
      ['incidents', 1],
    ]);
    expect(providerAlerts({ providerId: null, unreadMessages: 1, leads, incidents }).map((a) => a.key)).toEqual(['messages']);
  });
});

describe('the package history filter', () => {
  const purchase = (id: string, status: string, createdAt: string) =>
    ({ id, status, createdAt, packageNameSnapshot: `Paket ${id}`, purchaseNumber: `PS-${id}`, mockPaymentReference: null }) as PackagePurchase;
  const rows = [
    purchase('1', 'PAID', '2026-09-30T20:59:59.000Z'),
    purchase('2', 'PAID', '2026-09-30T21:00:00.000Z'),
    purchase('3', 'FAILED', '2026-10-02T20:59:59.000Z'),
  ];
  const ids = (query: object) => filterPurchases(rows, readPurchaseFilter(query)).map((row) => row.id);

  it('takes whole Istanbul days, the newest first', () => {
    expect(ids({})).toEqual(['3', '2', '1']);
    expect(ids({ bas: '2026-10-01', son: '2026-10-02' })).toEqual(['3', '2']);
    expect(ids({ bas: '2026-10-02', son: '2026-10-01' })).toEqual(['3', '2']);
    expect(ids({ son: '2026-09-30', durum: 'PAID' })).toEqual(['1']);
  });

  it('drops values the form does not offer and keeps the rest in the address', () => {
    expect(ids({ durum: 'NONSENSE', bas: 'dün' })).toHaveLength(3);
    const filter = readPurchaseFilter({ q: 'ps-3', durum: 'FAILED', bas: '2026-10-01' });
    expect(purchaseFilterQuery(filter)).toBe('?q=ps-3&durum=FAILED&bas=2026-10-01');
    expect(filterPurchases(rows, filter).map((row) => row.id)).toEqual(['3']);
  });
});

describe('csv', () => {
  it('quotes every cell and disarms formulas, but leaves numbers alone', () => {
    expect(toCsv([['=1+1', 'a"b;c', -5]])).toBe('﻿"\'=1+1";"a""b;c";"-5"\r\n');
  });
});
