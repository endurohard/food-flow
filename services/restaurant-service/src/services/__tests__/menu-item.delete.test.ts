/** Блюда: мягкое удаление и скрытие удалённых из всех выборок меню. */
import { MenuService } from '../menu.service';
import { menuItemSchema } from '../../routes/menu.routes';

const ENT = '22222222-2222-4222-8222-222222222222';
const REST = '33333333-3333-4333-8333-333333333333';

function svcWith(rows: any[] = [], rowCount = 1) {
  const svc = new MenuService('postgres://x/y');
  const calls: { sql: string; params: any[] }[] = [];
  (svc as any).pool = { query: async (sql: string, params: any[] = []) => { calls.push({ sql, params }); return { rows, rowCount }; } };
  return { svc, calls };
}

describe('Удаление блюда', () => {
  it('мягкое: UPDATE deleted_at, а не DELETE (проданное блюдо держит order_items)', async () => {
    const { svc, calls } = svcWith();
    expect(await svc.deleteItem('item-1', ENT)).toBe(true);
    const q = calls[0];
    expect(q.sql).not.toMatch(/DELETE FROM menu_items/);
    expect(q.sql).toMatch(/UPDATE menu_items SET deleted_at = CURRENT_TIMESTAMP, is_available = false/);
    expect(q.sql).toMatch(/enterprise_id = \$2/);
    expect(q.sql).toMatch(/deleted_at IS NULL/);
    expect(q.params).toEqual(['item-1', ENT]);
  });

  it('уже удалённое / чужое — false (роут отдаст 404)', async () => {
    const { svc } = svcWith([], 0);
    expect(await svc.deleteItem('item-1', ENT)).toBe(false);
  });
});

describe('Удалённые блюда не видны в меню и кассах', () => {
  it('список блюд точки', async () => {
    const { svc, calls } = svcWith();
    await svc.getItems(REST);
    expect(calls[0].sql).toMatch(/mi\.restaurant_id = \$1 AND mi\.deleted_at IS NULL/);
  });

  it('карточка блюда', async () => {
    const { svc, calls } = svcWith();
    await svc.getItemById('item-1');
    expect(calls[0].sql).toMatch(/mi\.id = \$1 AND mi\.deleted_at IS NULL/);
  });

  it('полное меню по категориям', async () => {
    const { svc, calls } = svcWith();
    await svc.getFullMenu(REST).catch(() => undefined);
    const q = calls.find((c) => /GROUP BY mi\.id/.test(c.sql))!;
    expect(q.sql).toMatch(/mi\.restaurant_id = \$1 AND mi\.deleted_at IS NULL/);
  });

  it('стоп-лист', async () => {
    const { svc, calls } = svcWith();
    await svc.getStopList(REST, ENT);
    expect(calls[0].sql).toMatch(/deleted_at IS NULL/);
  });
});

describe('Новое блюдо', () => {
  it('точка проверяется по предприятию', async () => {
    const { svc, calls } = svcWith([]);
    expect(await svc.restaurantBelongs(REST, ENT)).toBe(false);
    expect(calls[0].sql).toMatch(/id = \$1 AND enterprise_id = \$2/);
    expect(calls[0].params).toEqual([REST, ENT]);
  });

  it('пустые калории/время/вес из формы (null) принимаются', () => {
    const body = { name: 'Лунго', description: '', price: 100, calories: null, preparationTime: null, weightGrams: null,
      isVegetarian: false, icon: 'coffee', iconColor: 'cream', loyaltyDiscountAllowed: true, promoDiscountAllowed: true };
    expect(menuItemSchema.validate(body).error).toBeUndefined();
  });
});
