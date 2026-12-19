const api = require('../sales-overview');
test('быстрые периоды с переходом года',()=>{
  const d=new Date(2026,0,1,1);
  expect(api.period('yesterday',d)).toEqual({from:'2025-12-31',to:'2025-12-31'});
  expect(api.period('today',d)).toEqual({from:'2026-01-01',to:'2026-01-01'});
  expect(api.period('month',new Date(2026,1,7))).toEqual({from:'2026-02-01',to:'2026-02-07'});
  expect(api.period('week',d)).toEqual(api.week(d));
});

test('семь местных календарных дней, вся сеть', () => {
  const period = api.week(new Date(2026, 0, 3, 0, 5));
  expect(api.url(period)).toBe('/api/finance/reports/sales-overview?from=2025-12-28&to=2026-01-03');
});

test('лимит включительно и фильтр точки', () => {
  const period = {from:'2026-01-01', to:'2026-04-03', restaurantId:'a-b'};
  expect(api.url(period)).toMatch(/&restaurantId=a-b$/);
  for (const to of ['2026-04-04','2025-12-31','']) expect(() => api.url({...period,to})).toThrow();
});

test('динамика оплаченных продаж: ноль не означает отсутствие данных', () => {
  expect(api.change(125,100)).toBe('+25%');
  expect(api.change(0,100)).toBe('−100%');
  expect(api.change(5,0)).toBe('');
  expect(api.change(null,40)).toBe('');
});
