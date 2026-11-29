import fs from 'fs';
import path from 'path';

// Колонки pbx_* читались кодом годами, а миграции их не создавали — на проде
// это 500 «column does not exist». Сверяем: каждая pbx_*-колонка из SQL роутов
// телефонии добавлена какой-то миграцией в нужную таблицу.
const root = path.resolve(__dirname, '../../../../..');
const migrations = fs
  .readdirSync(path.join(root, 'database/migrations'))
  .filter((f) => f.endsWith('.sql'))
  .map((f) => fs.readFileSync(path.join(root, 'database/migrations', f), 'utf8'))
  .join('\n');

function created(table: string, col: string): boolean {
  return new RegExp(`ALTER TABLE\\s+${table}\\s+ADD COLUMN\\s+(IF NOT EXISTS\\s+)?${col}\\b`, 'i').test(migrations);
}

function pbxCols(file: string): string[] {
  const src = fs.readFileSync(path.join(root, file), 'utf8');
  return [...new Set(src.match(/\bpbx_[a-z_]+\b/g) || [])];
}

describe('колонки телефонии созданы миграциями', () => {
  it('restaurants: всё, что читает/пишет pbx.routes.ts', () => {
    const cols = pbxCols('services/restaurant-service/src/routes/pbx.routes.ts');
    expect(cols).toContain('pbx_websocket_url');
    expect(cols.filter((c) => !created('restaurants', c))).toEqual([]);
  });

  it('users: колонки pbx-settings из user.routes.ts', () => {
    const src = fs.readFileSync(path.join(root, 'services/user-service/src/routes/user.routes.ts'), 'utf8');
    const block = src.slice(src.indexOf("'/:userId/pbx-settings'"));
    const cols = [...new Set(block.match(/\bpbx_[a-z_]+\b/g) || [])];
    expect(cols).toContain('pbx_ws_password');
    expect(cols.filter((c) => !created('users', c))).toEqual([]);
  });
});
