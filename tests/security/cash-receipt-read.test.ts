import { readCashReceiptTrail } from '../../src/modules/orders-core/cash/cash-receipt-read';

it('binds every exact-order receipt read to tenant, company, entity and order, with bounded explicit projection', async () => {
  const query = jest.fn(async () => []), tx: any = { $queryRaw: query };
  expect(await readCashReceiptTrail(tx, { tenantId: 'tenant-a', companyId: 'company-a', legalEntityId: 'entity-a' }, 'order-a')).toEqual({ items: [], hasMore: false });
  const [sql, ...bindings] = query.mock.calls[0] as unknown as [TemplateStringsArray, ...string[]];
  expect(bindings).toEqual(['tenant-a', 'company-a', 'entity-a', 'order-a']);
  expect(sql.join('?')).toMatch(/LIMIT 21/);
  expect(sql.join('?')).not.toMatch(/SELECT\s+\*|password|token|email/i);
});

it('preserves actual actor, operation, exact amount and time while marking truncated history honestly', async () => {
  const rows = Array.from({ length: 21 }, (_, n) => ({ operationId: `operation-${n}`, action: 'accept', occurredAt: new Date(1800000000000 - n * 1000), actorName: 'Receiver', amount: '99999999999999.0001', currency: 'UZS', warehouseName: 'Warehouse A', recipientName: 'Receiver' }));
  const tx: any = { $queryRaw: jest.fn(async () => rows) };
  const result = await readCashReceiptTrail(tx, { tenantId: 'a', companyId: 'b', legalEntityId: 'c' }, 'd');
  expect(result.hasMore).toBe(true); expect(result.items).toHaveLength(20);
  expect(result.items[19]).toEqual({ ...rows[0], occurredAt: rows[0].occurredAt.toISOString() });
  expect(result.items[0].operationId).toBe('operation-19');
});

it('propagates database errors instead of fabricating an empty receipt trail', async () => {
  const tx: any = { $queryRaw: jest.fn(async () => { throw Error('unavailable'); }) };
  await expect(readCashReceiptTrail(tx, { tenantId: 'a', companyId: 'b', legalEntityId: 'c' }, 'd')).rejects.toThrow('unavailable');
});
