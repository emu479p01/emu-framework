import { beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AnyMeta, Kernel } from '@emu/core';
import { buildServer } from '../src/server.js';
import { applyErpSample } from './fixtures/erpSample.js';
import { completeTestSetup, TEST_SETUP_CODE } from './setupHelper.js';

const base = { app: 'erp', model: 'MiniERPApplication', layer: 'SYS' } as const;
type Filter = { ref: string; operator: string; value: unknown };
type Parameter = { name: string; type: string };

/** One View per filter: every field type, literal and parameter values, against stored and legacy-NULL rows. */
describe('View filters bind every field type', () => {
  let app: FastifyInstance;
  let kernel: Kernel;
  let admin: { cookie: string };
  const cases: Array<{ name: string; filter: Filter; extraFilters?: Filter[]; parameters?: Parameter[]; query?: string; expected: string[] }> = [
    { name: 'StringEq', filter: { ref: 't.code', operator: 'eq', value: 'A' }, expected: ['A'] },
    { name: 'StringContains', filter: { ref: 't.code', operator: 'contains', value: 'B' }, expected: ['B'] },
    { name: 'IntGt', filter: { ref: 't.qty', operator: 'gt', value: 1 }, expected: ['B'] },
    { name: 'RealLte', filter: { ref: 't.price', operator: 'lte', value: 1.5 }, expected: ['A', 'C'] },
    { name: 'BoolFalse', filter: { ref: 't.flag', operator: 'eq', value: false }, expected: ['B', 'C'] },
    { name: 'BoolTrue', filter: { ref: 't.flag', operator: 'eq', value: true }, expected: ['A'] },
    { name: 'BoolNeTrue', filter: { ref: 't.flag', operator: 'ne', value: true }, expected: ['B', 'C'] },
    { name: 'BoolIn', filter: { ref: 't.flag', operator: 'in', value: [false] }, expected: ['B', 'C'] },
    { name: 'DateGte', filter: { ref: 't.day', operator: 'gte', value: '2027-02-01' }, expected: ['B'] },
    { name: 'DateTimeLt', filter: { ref: 't.at', operator: 'lt', value: '2027-01-02T00:00:00.000Z' }, expected: ['A'] },
    { name: 'EnumEq', filter: { ref: 't.status', operator: 'eq', value: 1 }, expected: ['B'] },
    { name: 'ReferenceIn', filter: { ref: 't.customer', operator: 'in', value: [1] }, expected: ['A', 'B'] },
    { name: 'NullEq', filter: { ref: 't.qty', operator: 'eq', value: null }, expected: ['C'] },
    { name: 'ParamBoolFalse', filter: { ref: 't.flag', operator: 'eq', value: { parameter: 'paid' } }, parameters: [{ name: 'paid', type: 'boolean' }], query: 'param.paid=false', expected: ['B', 'C'] },
    { name: 'ParamBoolTrue', filter: { ref: 't.flag', operator: 'eq', value: { parameter: 'paid' } }, parameters: [{ name: 'paid', type: 'boolean' }], query: 'param.paid=1', expected: ['A'] },
    { name: 'ParamInt', filter: { ref: 't.qty', operator: 'eq', value: { parameter: 'q' } }, parameters: [{ name: 'q', type: 'int' }], query: 'param.q=1', expected: ['A'] },
    { name: 'ParamReal', filter: { ref: 't.price', operator: 'gt', value: { parameter: 'p' } }, parameters: [{ name: 'p', type: 'real' }], query: 'param.p=1.5', expected: ['B'] },
    { name: 'ParamDate', filter: { ref: 't.day', operator: 'lt', value: { parameter: 'd' } }, parameters: [{ name: 'd', type: 'date' }], query: 'param.d=2027-02-01', expected: ['A', 'C'] },
    { name: 'ParamDateTime', filter: { ref: 't.at', operator: 'gte', value: { parameter: 'a' } }, parameters: [{ name: 'a', type: 'datetime' }], query: 'param.a=2027-01-02T00:00:00Z', expected: ['B', 'C'] },
    { name: 'ParamEnumIn', filter: { ref: 't.status', operator: 'in', value: { parameter: 's' } }, parameters: [{ name: 's', type: 'int' }], query: 'param.s=0,1', expected: ['A', 'B', 'C'] },
    { name: 'ParamSharedInAndEq', filter: { ref: 't.flag', operator: 'eq', value: { parameter: 'f' } }, extraFilters: [{ ref: 't.flag', operator: 'in', value: { parameter: 'f' } }], parameters: [{ name: 'f', type: 'boolean' }], query: 'param.f=true', expected: ['A'] },
    { name: 'ParamDateTimeSharedIn', filter: { ref: 't.at', operator: 'gte', value: { parameter: 'a' } }, extraFilters: [{ ref: 't.at', operator: 'in', value: { parameter: 'a' } }], parameters: [{ name: 'a', type: 'datetime' }], query: 'param.a=2027-01-02T00:00:00Z', expected: ['B'] },
    { name: 'BoolEqNull', filter: { ref: 't.flag', operator: 'eq', value: null }, expected: ['B', 'C'] },
    { name: 'BoolNeNull', filter: { ref: 't.flag', operator: 'ne', value: null }, expected: ['A'] },
    { name: 'ParamString', filter: { ref: 't.code', operator: 'eq', value: { parameter: 'c' } }, parameters: [{ name: 'c', type: 'string' }], query: 'param.c=C', expected: ['C'] },
  ];

  beforeAll(async () => {
    app = buildServer({ setupCode: TEST_SETUP_CODE });
    await app.ready();
    admin = await completeTestSetup(app);
    kernel = (app as unknown as { kernel: Kernel }).kernel;
    applyErpSample(kernel);
    const fw = kernel.designerContext().select('FW_WebArtifact').toArray().map((row) => JSON.parse(String(row.f.json)) as AnyMeta);
    const artifacts: AnyMeta[] = [
      { kind: 'enum', name: 'ERP_TypesStatus', ...base, values: [{ name: 'Open', value: 0 }, { name: 'Done', value: 1 }] },
      {
        kind: 'table', name: 'ERP_Types', ...base,
        fields: [
          { name: 'code', type: 'string' }, { name: 'qty', type: 'int' }, { name: 'price', type: 'real' },
          { name: 'flag', type: 'boolean' }, { name: 'day', type: 'date' }, { name: 'at', type: 'datetime' },
          { name: 'status', type: 'enum', enumName: 'ERP_TypesStatus' },
          { name: 'customer', type: 'reference', reference: { table: 'ERP_CustTable' } },
        ],
      },
      ...cases.map((entry) => ({
        kind: 'view', name: `ERP_Types${entry.name}`, ...base,
        source: { table: 'ERP_Types', alias: 't' },
        columns: [{ name: 'code', expression: { type: 'field', ref: 't.code' } }],
        parameters: entry.parameters ?? [],
        filters: [entry.filter, ...(entry.extraFilters ?? [])],
        orderBy: [{ column: 'code', direction: 'asc' }],
      })),
      {
        kind: 'view', name: 'ERP_TypesByCustomerUnpaid', ...base,
        source: { table: 'ERP_CustTable', alias: 'c' },
        joins: [{ type: 'left', table: 'ERP_Types', alias: 't', on: [{ left: 'c.id', right: 't.customer' }] }],
        columns: [{ name: 'customer', expression: { type: 'field', ref: 'c.name' } }, { name: 'code', expression: { type: 'field', ref: 't.code' } }],
        filters: [{ ref: 't.flag', operator: 'eq', value: false }],
        orderBy: [{ column: 'customer', direction: 'asc' }, { column: 'code', direction: 'asc' }],
      },
    ] as AnyMeta[];
    expect(kernel.applyWebArtifacts([...fw, ...artifacts])).toEqual([]);
    kernel.sync();
    const ctx = kernel.context();
    const customer = ctx.newRecord('ERP_CustTable').setMany({ accountNum: 'C1', name: 'One' }).insert();
    const other = ctx.newRecord('ERP_CustTable').setMany({ accountNum: 'C2', name: 'Two' }).insert();
    ctx.newRecord('ERP_CustTable').setMany({ accountNum: 'C3', name: 'Three (no rows)' }).insert();
    expect(customer.id).toBe(1);
    ctx.newRecord('ERP_Types').setMany({ code: 'A', qty: 1, price: 1.5, flag: true, day: '2027-01-15', at: '2027-01-01T08:00:00.000Z', status: 0, customer: customer.id }).insert();
    ctx.newRecord('ERP_Types').setMany({ code: 'B', qty: 5, price: 9.25, flag: false, day: '2027-02-01', at: '2027-01-02T00:00:00.000Z', status: 1, customer: customer.id }).insert();
    ctx.newRecord('ERP_Types').setMany({ code: 'C', price: 0, day: '2027-01-31', at: '2027-03-01T00:00:00.000Z', status: 0, customer: other.id }).insert();
    // Simulate a row written before unset booleans were stored as 0; the next boot sync backfills it.
    kernel.db.prepare(`UPDATE "ERP_Types" SET flag = NULL WHERE code = 'C'`).run();
    kernel.sync();
    expect(kernel.db.prepare(`SELECT flag FROM "ERP_Types" WHERE code = 'C'`).get()).toEqual({ flag: 0 });
  });

  it('stores an unset boolean as 0 on insert', () => {
    const row = kernel.context().newRecord('ERP_Types').setMany({ code: 'tmp' }).insert();
    expect(kernel.db.prepare('SELECT flag FROM "ERP_Types" WHERE id = ?').get(row.id)).toEqual({ flag: 0 });
    row.delete();
  });

  for (const entry of cases) {
    it(`${entry.name}: ${entry.filter.ref} ${entry.filter.operator} ${JSON.stringify(entry.filter.value)}`, async () => {
      const response = await app.inject({ method: 'GET', url: `/api/views/ERP_Types${entry.name}/data${entry.query ? `?${entry.query}` : ''}`, headers: admin });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data.map((row: { code: string }) => row.code)).toEqual(entry.expected);
    });
  }

  it('keeps LEFT JOIN rows without a match out of a boolean filter on the joined table', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/views/ERP_TypesByCustomerUnpaid/data', headers: admin });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data).toEqual([{ customer: 'One', code: 'B' }, { customer: 'Two', code: 'C' }]);
  });

  it('rejects a bad value for a parameter shared by an in filter and another filter', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/views/ERP_TypesParamSharedInAndEq/data?param.f=maybe', headers: admin });
    expect(response.statusCode).toBe(422);
  });

  it('lists filter booleans through the generic data API, treating legacy NULL as false', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/data/ERP_Types?filter.flag.eq=false&sort=code', headers: admin });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data.map((row: { code: string }) => row.code)).toEqual(['B', 'C']);
  });
});
