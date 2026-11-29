import { Request, Response, NextFunction } from 'express';

// Идентификаторы в БД — uuid. Без проверки на входе строка вроде "x" доходит
// до Postgres, тот падает на «invalid input syntax for type uuid», и клиент
// получает 500 — в логах это выглядит как сбой сервиса, хотя ошибся вызывающий.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): boolean {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Обработчик для router.param: не-uuid в пути → 400 с понятным текстом. */
export function uuidParam(req: Request, res: Response, next: NextFunction, value: string, name: string) {
  if (isUuid(value)) return next();
  return res.status(400).json({
    error: `Некорректный идентификатор в адресе (${name}): ожидается UUID`,
  });
}
