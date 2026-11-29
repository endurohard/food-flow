-- ============================================================
-- Миграция 070: недостающие колонки настроек телефонии (WebSocket)
-- ============================================================
-- Код restaurant-service (pbx.routes.ts) и user-service (user.routes.ts)
-- с коммита 1a96902 читает и пишет pbx_websocket_url, pbx_use_websocket и
-- pbx_ws_password, а миграция 005 их так и не создала. Итог на проде:
-- GET/PUT /api/restaurants/:id/pbx-settings и /api/users/:id/pbx-settings
-- отдавали 500 «column ... does not exist», блок телефонии в «Настройках»
-- не загружался и не сохранялся. Только добавление колонок, данные не трогаем.

ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS pbx_websocket_url VARCHAR(255);
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS pbx_use_websocket BOOLEAN DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS pbx_ws_password VARCHAR(255);

COMMENT ON COLUMN restaurants.pbx_websocket_url IS 'Адрес WebSocket АТС (wss://...) для SIP через браузер';
COMMENT ON COLUMN restaurants.pbx_use_websocket IS 'Подключаться к АТС через WebSocket вместо нативного SIP';
COMMENT ON COLUMN users.pbx_ws_password IS 'Пароль оператора для WebSocket-подключения к АТС';
