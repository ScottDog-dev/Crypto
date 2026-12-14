import { describe, expect, it } from 'vitest';
import {
  COINALYZE_INTERVALS,
  DEFAULT_COINALYZE_INTERVAL,
  fundingHistoryValue,
  toCoinalyzeInterval,
} from '../coinalyzeOrderflow';

describe('toCoinalyzeInterval', () => {
  it('passes through every Coinalyze interval', () => {
    for (const interval of COINALYZE_INTERVALS) {
      expect(toCoinalyzeInterval(interval)).toBe(interval);
    }
  });

  it('maps chart intervals onto Coinalyze names', () => {
    expect(toCoinalyzeInterval('1m')).toBe('1min');
    expect(toCoinalyzeInterval('5m')).toBe('5min');
    expect(toCoinalyzeInterval('15m')).toBe('15min');
    expect(toCoinalyzeInterval('30m')).toBe('30min');
    expect(toCoinalyzeInterval('1h')).toBe('1hour');
    expect(toCoinalyzeInterval('2h')).toBe('2hour');
    expect(toCoinalyzeInterval('4h')).toBe('4hour');
    expect(toCoinalyzeInterval('6h')).toBe('6hour');
    expect(toCoinalyzeInterval('12h')).toBe('12hour');
    expect(toCoinalyzeInterval('1d')).toBe('daily');
    expect(toCoinalyzeInterval('24h')).toBe('daily');
    expect(toCoinalyzeInterval(' 1H ')).toBe('1hour');
  });

  it('defaults when the interval is missing or not supported', () => {
    expect(DEFAULT_COINALYZE_INTERVAL).toBe('4hour');
    expect(toCoinalyzeInterval(undefined)).toBe('4hour');
    expect(toCoinalyzeInterval(null)).toBe('4hour');
    expect(toCoinalyzeInterval('')).toBe('4hour');
    expect(toCoinalyzeInterval('   ')).toBe('4hour');
    expect(toCoinalyzeInterval('3h')).toBe('4hour');
    expect(toCoinalyzeInterval('8hour')).toBe('4hour');
    expect(toCoinalyzeInterval('1w')).toBe('4hour');
    expect(toCoinalyzeInterval(['1h', '4h'])).toBe('1hour');
  });
});

describe('fundingHistoryValue', () => {
  it('reads the OHLC close, which is the funding rate', () => {
    const point = { t: 1622548800, o: 0.0001, h: 0.0002, l: 0.00005, c: 0.00015 };
    expect(fundingHistoryValue(point)).toBe(0.00015);
  });

  it('keeps sub-basis-point rates that an integer parse would zero', () => {
    expect(fundingHistoryValue({ t: 1, o: 0.00001, h: 0.00002, l: 0.000008, c: 0.00001234 })).toBe(0.00001234);
    expect(fundingHistoryValue({ c: '0.00001234' })).toBe(0.00001234);
    expect(fundingHistoryValue({ c: '1.23e-4' })).toBeCloseTo(0.000123);
    expect(fundingHistoryValue({ c: '-0.000087' })).toBe(-0.000087);
  });

  it('does not treat a missing v field as the value', () => {
    expect(fundingHistoryValue({ t: 1, o: 0.0001, h: 0.0002, l: 0.00005, c: 0.000091 })).not.toBe(0);
    expect(fundingHistoryValue({ t: 1, o: 0.0001, h: 0.0002, l: 0.00005, c: 0.000091 })).toBe(0.000091);
  });

  it('keeps an explicit zero close', () => {
    expect(fundingHistoryValue({ c: 0, v: 0.01 })).toBe(0);
    expect(fundingHistoryValue({ c: '0', v: 0.01 })).toBe(0);
  });

  it('falls back when the provider stores the rate outside the close', () => {
    expect(fundingHistoryValue({ t: 1, v: 0.0002 })).toBe(0.0002);
    expect(fundingHistoryValue({ fundingRate: '0.00033' })).toBe(0.00033);
    expect(fundingHistoryValue({ fr: -0.00004 })).toBe(-0.00004);
  });

  it('returns 0 when no numeric rate is present', () => {
    expect(fundingHistoryValue(null)).toBe(0);
    expect(fundingHistoryValue({})).toBe(0);
    expect(fundingHistoryValue({ c: 'not-a-rate', v: '' })).toBe(0);
  });
});
