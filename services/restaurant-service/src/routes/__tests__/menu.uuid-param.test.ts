// Кривой id в адресе раньше доходил до Postgres и превращался в 500
// («invalid input syntax for type uuid»). Проверяем, что роутер меню
// отбивает его 400 до запроса в БД, а настоящий uuid пропускает.
jest.mock('../../services/menu.service', () => ({
  MenuService: jest.fn().mockImplementation(() => ({
    getItems: jest.fn().mockResolvedValue([]),
  })),
}));

import router from '../menu.routes';
import { isUuid } from '../../middleware/uuid-param';

const UUID = 'ceabc91c-aed1-4154-bf96-7a74f665512a';

function run(url: string, query: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const res: any = {
      statusCode: 200,
      status(c: number) { this.statusCode = c; return this; },
      json(b: any) { resolve({ status: this.statusCode, body: b }); return this; },
      setHeader() {}, getHeader() {}, end() { resolve({ status: this.statusCode, body: null }); },
    };
    const req: any = { method: 'GET', url, originalUrl: url, query, headers: {}, params: {} };
    (router as any).handle(req, res, (err?: any) => (err ? reject(err) : resolve({ status: 404, body: null })));
  });
}

describe('uuid в путях роутера меню', () => {
  it('isUuid различает uuid и мусор', () => {
    expect(isUuid(UUID)).toBe(true);
    expect(isUuid('x')).toBe(false);
    expect(isUuid(UUID + 'x')).toBe(false);
    expect(isUuid(undefined)).toBe(false);
  });

  it('GET /x/menu-items → 400, а не 500', async () => {
    const r = await run('/x/menu-items');
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/UUID/);
  });

  it('GET /<uuid>/menu-items проходит до сервиса', async () => {
    const r = await run(`/${UUID}/menu-items`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ items: [] });
  });

  it('кривой categoryId → 400', async () => {
    const r = await run(`/${UUID}/menu-items?categoryId=abc`, { categoryId: 'abc' });
    expect(r.status).toBe(400);
  });

  it('GET /menu-items/x → 400', async () => {
    const r = await run('/menu-items/x');
    expect(r.status).toBe(400);
  });
});
