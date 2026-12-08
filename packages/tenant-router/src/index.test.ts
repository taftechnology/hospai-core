import { describe, expect, it } from 'vitest';
import {
  JurisdictionUnavailableError,
  assertJurisdictionMatch,
  JurisdictionMismatchError,
  locationHintFromTimeZone,
  InvalidTimeZoneError,
  resolveOrgEntitlementStub,
  resolveOrgStub,
  resolvePropertyStub,
  TENANT_ROUTER_PACKAGE,
} from './index.js';

describe('tenant-router', () => {
  it('exports package sentinel', () => {
    expect(TENANT_ROUTER_PACKAGE).toBe('@hospai/tenant-router');
  });

  it('maps time zones to location hints', () => {
    expect(locationHintFromTimeZone('Europe/Berlin')).toBe('weur');
    expect(locationHintFromTimeZone('America/New_York')).toBe('enam');
    expect(locationHintFromTimeZone('America/Los_Angeles')).toBe('wnam');
    expect(locationHintFromTimeZone('Asia/Tokyo')).toBe('apac');
    expect(locationHintFromTimeZone('Australia/Sydney')).toBe('oc');
    expect(() => locationHintFromTimeZone('Not/AZone')).toThrow(InvalidTimeZoneError);
  });

  it('resolves org stubs via idFromName', () => {
    const stub = { kind: 'org' };
    const ns = {
      idFromName(name: string) {
        expect(name).toBe('org_1');
        return { id: name };
      },
      get() {
        return stub;
      },
    };
    expect(resolveOrgStub(ns, { orgId: 'org_1' })).toBe(stub);
  });

  it('resolveOrgEntitlementStub passes the location hint to ns.get only when given', () => {
    const gets: unknown[] = [];
    const ns = {
      idFromName: (name: string) => ({ id: name }),
      get(_id: unknown, opts?: { locationHint?: string }) {
        gets.push(opts);
        return { kind: 'ent' };
      },
    };
    resolveOrgEntitlementStub(ns, 'org_1', { locationHint: 'apac' });
    resolveOrgEntitlementStub(ns, 'org_1');
    resolveOrgEntitlementStub(ns, 'org_1', {});
    expect(gets).toEqual([{ locationHint: 'apac' }, undefined, undefined]);
  });

  it('resolves via idFromName on the namespace when jurisdiction is null', () => {
    const calls: string[] = [];
    const stub = { kind: 'stub' };
    const ns = {
      idFromName(name: string) {
        calls.push(`DEFAULT::${name}`);
        return { id: name };
      },
      get() {
        return stub;
      },
    };
    expect(resolvePropertyStub(ns, { orgId: 'o1', propertyId: 'p1', jurisdiction: null })).toBe(stub);
    expect(calls).toEqual(['DEFAULT::p1']);
  });

  it('fails closed when jurisdiction is required but ns.jurisdiction is missing', () => {
    const ns = {
      idFromName(name: string) {
        return { id: `DEFAULT-NAMESPACE::${name}` };
      },
      get(id: unknown) {
        return { opened: id };
      },
    };
    expect(() =>
      resolvePropertyStub(ns, { orgId: 'o1', propertyId: 'prop_123', jurisdiction: 'eu' }),
    ).toThrow(JurisdictionUnavailableError);
  });

  it('uses jurisdictional subnamespace when available', () => {
    const opened: string[] = [];
    const euNs = {
      idFromName(name: string) {
        opened.push(`eu::${name}`);
        return { id: `eu-${name}` };
      },
      get(id: unknown) {
        return { stub: id };
      },
    };
    const ns = {
      idFromName(name: string) {
        opened.push(`DEFAULT::${name}`);
        return { id: name };
      },
      jurisdiction(j: string) {
        expect(j).toBe('eu');
        return euNs;
      },
      get() {
        throw new Error('should not get on default ns');
      },
    };
    const result = resolvePropertyStub(ns, {
      orgId: 'o1',
      propertyId: 'prop_123',
      jurisdiction: 'eu',
    });
    expect(result).toEqual({ stub: { id: 'eu-prop_123' } });
    expect(opened).toEqual(['eu::prop_123']);
  });

  it('assertJurisdictionMatch refuses mismatch', () => {
    expect(() => assertJurisdictionMatch(undefined, 'eu')).toThrow(JurisdictionMismatchError);
    expect(() => assertJurisdictionMatch('us', 'eu')).toThrow(JurisdictionMismatchError);
    expect(() => assertJurisdictionMatch('eu', 'eu')).not.toThrow();
    expect(() => assertJurisdictionMatch(null, null)).not.toThrow();
    // undefined expected = not yet wired
    expect(() => assertJurisdictionMatch(null, undefined)).not.toThrow();
  });

  it('simulates jurisdiction locally by prefixing the object name', () => {
    const opened: string[] = [];
    const ns = {
      idFromName(name: string) {
        opened.push(name);
        return { id: name };
      },
      jurisdiction() {
        throw new Error('Jurisdiction restrictions are not implemented in workerd.');
      },
      get(id: unknown) {
        return { stub: id };
      },
    };
    resolvePropertyStub(ns, { orgId: 'o1', propertyId: 'prop_123', jurisdiction: 'eu' }, {
      simulateJurisdiction: true,
    });
    expect(opened).toEqual(['eu::prop_123']);
  });

  it('still fails closed when jurisdiction() is unimplemented and simulation is off', () => {
    const ns = {
      idFromName(name: string) {
        return { id: name };
      },
      jurisdiction() {
        throw new Error('Jurisdiction restrictions are not implemented in workerd.');
      },
      get() {
        return {};
      },
    };
    expect(() =>
      resolvePropertyStub(ns, { orgId: 'o1', propertyId: 'prop_123', jurisdiction: 'eu' }),
    ).toThrow(JurisdictionUnavailableError);
  });
});
