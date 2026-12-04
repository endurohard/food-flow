import router from '../delivery.routes';

function routeIndex(path: string, method: 'get' | 'post' | 'put' | 'delete'): number {
  return (router as any).stack.findIndex((layer: any) =>
    layer.route && layer.route.path === path && layer.route.methods[method]
  );
}

describe('delivery routes: порядок статических роутов', () => {
  it('GET /zones объявлен раньше GET /:id — иначе "zones" уходит в getById как UUID', () => {
    const zones = routeIndex('/zones', 'get');
    const byId = routeIndex('/:id', 'get');
    expect(zones).toBeGreaterThanOrEqual(0);
    expect(byId).toBeGreaterThanOrEqual(0);
    expect(zones).toBeLessThan(byId);
  });
});
