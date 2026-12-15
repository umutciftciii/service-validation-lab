import { describe, expect, it } from 'vitest';
import { buildAdminDashboardMetrics } from '../lib/dashboard-metrics';
import { buildDashboardQueues, buildDashboardReachQueues } from '../lib/dashboard-overview';
import {
  formatAge,
  NO_ELIGIBLE_PROVIDER_HREF,
  normalizeUnansweredPriority,
  normalizeUnansweredState,
  NOTIFICATION_OUTCOME_LABELS,
  priorityFilterLabel,
  priorityLabel,
  REACH_STATE_DESCRIPTIONS,
  REACH_STATE_LABELS,
  requestAvailableLogsHref,
  UNANSWERED_OVER_24H_HREF,
} from '../lib/request-reach';

/**
 * G-10 PR-B — the admin's words and links for a request's reach. SENT is the
 * transport's acceptance: nothing here may read it as delivered or read.
 */

const THRESHOLDS = { attentionHours: 24, urgentHours: 72 };

describe('reach wording', () => {
  it('never calls a sent mail delivered or read', () => {
    const words = [
      ...Object.values(REACH_STATE_LABELS),
      ...Object.values(REACH_STATE_DESCRIPTIONS),
      ...Object.values(NOTIFICATION_OUTCOME_LABELS),
    ].join(' ');
    expect(words).not.toMatch(/ulaştı|okundu|teslim edildi|iletildi/);
    expect(REACH_STATE_DESCRIPTIONS.NOTIFIED_NO_OFFER).toContain('teslim ya da okunma kanıtı değildir');
  });

  it('says a withdrawn business does not count as able to answer', () => {
    expect(REACH_STATE_DESCRIPTIONS.NO_ELIGIBLE_PROVIDER).toContain('teklif verip geri çeken hizmet veren sayılmaz');
  });

  it('words the priorities from the API thresholds', () => {
    expect(priorityLabel('OVER_72H', THRESHOLDS)).toBe('72 saatten eski');
    expect(priorityLabel('OVER_24H', THRESHOLDS)).toBe('24–72 saat');
    expect(priorityLabel('UNDER_24H', THRESHOLDS)).toBe('24 saatten yeni');
    expect(priorityFilterLabel('AT_LEAST_24H', THRESHOLDS)).toBe('24 saat ve daha eski');
  });

  it('formats an age in hours and days', () => {
    expect(formatAge(5)).toBe('5 saat');
    expect(formatAge(48)).toBe('2 gün');
    expect(formatAge(53)).toBe('2 gün 5 saat');
  });
});

describe('links', () => {
  it('filters the notification log by this request, the "new request" template and, given one, a business — encoded', () => {
    expect(requestAvailableLogsHref('req1')).toBe('/notifications?requestId=req1&template=request-available');
    expect(requestAvailableLogsHref('req1', 'prov1')).toBe(
      '/notifications?requestId=req1&template=request-available&providerId=prov1',
    );
    // An id is data, never markup or a second parameter.
    expect(requestAvailableLogsHref('a&b=c<x>')).toBe(
      '/notifications?requestId=a%26b%3Dc%3Cx%3E&template=request-available',
    );
  });

  it('accepts only known filter values', () => {
    expect(normalizeUnansweredState('NO_ELIGIBLE_PROVIDER')).toBe('NO_ELIGIBLE_PROVIDER');
    expect(normalizeUnansweredState('HAS_OFFERS')).toBe('');
    expect(normalizeUnansweredState(undefined)).toBe('');
    expect(normalizeUnansweredPriority('AT_LEAST_24H')).toBe('AT_LEAST_24H');
    expect(normalizeUnansweredPriority('OVER_72H')).toBe('OVER_72H');
    expect(normalizeUnansweredPriority('1=1')).toBe('');
  });
});

describe('the dashboard counters', () => {
  const base = {
    totalRequests: 0,
    pendingRequests: 0,
    inReviewRequests: 0,
    approvedProviders: 0,
    pendingProviders: 0,
    totalOffers: 0,
    refundableOffers: 0,
    packagePurchases: 0,
    openSupportTickets: 0,
    openRequestReports: 0,
  };

  it('link each count to the queue view whose total it is', () => {
    const metrics = buildAdminDashboardMetrics({ ...base, noEligibleProviderRequests: 3, unansweredOver24hRequests: 5 });
    expect(metrics.find((metric) => metric.key === 'noEligibleProviderRequests')).toMatchObject({
      value: 3,
      href: NO_ELIGIBLE_PROVIDER_HREF,
      tone: 'error',
    });
    expect(metrics.find((metric) => metric.key === 'unansweredOver24hRequests')).toMatchObject({
      value: 5,
      href: UNANSWERED_OVER_24H_HREF,
      tone: 'warning',
    });
    expect(NO_ELIGIBLE_PROVIDER_HREF).toBe('/requests/unanswered?state=NO_ELIGIBLE_PROVIDER');
    expect(UNANSWERED_OVER_24H_HREF).toBe('/requests/unanswered?priority=AT_LEAST_24H');
  });

  it('are not built for a session the API sent no count to (no REQUESTS_READ)', () => {
    const keys = buildAdminDashboardMetrics(base).map((metric) => metric.key);
    expect(keys).not.toContain('noEligibleProviderRequests');
    expect(keys).not.toContain('unansweredOver24hRequests');
  });

  it('wear no badge at zero', () => {
    const metrics = buildAdminDashboardMetrics({ ...base, noEligibleProviderRequests: 0, unansweredOver24hRequests: 0 });
    expect(metrics.find((metric) => metric.key === 'noEligibleProviderRequests')?.tone).toBe('neutral');
  });

  it('are drawn in their own card, never in the action strip, and only for a session that may open the queue', () => {
    const metrics = buildAdminDashboardMetrics({ ...base, noEligibleProviderRequests: 2, unansweredOver24hRequests: 4 });
    const all = () => true;
    expect(buildDashboardReachQueues(metrics, all).map((cell) => [cell.metricKey, cell.value, cell.href])).toEqual([
      ['noEligibleProviderRequests', 2, NO_ELIGIBLE_PROVIDER_HREF],
      ['unansweredOver24hRequests', 4, UNANSWERED_OVER_24H_HREF],
    ]);
    expect(buildDashboardQueues(metrics, all).map((cell) => cell.metricKey)).not.toContain('noEligibleProviderRequests');
    expect(buildDashboardReachQueues(metrics, (permission) => permission !== 'REQUESTS_READ')).toEqual([]);
  });
});
