import type { Pool } from 'pg';

export interface SalesFilter {
  enterpriseId: string;
  userId: string;
  from: string;
  to: string;
  restaurantId?: string;
}

// Один снимок данных для проверки полномочий, обоих периодов и всех срезов.
// Роль из JWT может относиться к другому предприятию пользователя.
export async function salesOverview(pool: Pool, filter: SalesFilter) {
  const { rows } = await pool.query(`
    WITH scope AS (
      SELECT e.id, coalesce(e.timezone, 'Europe/Moscow') AS tz,
             $3::date AS first_day, $4::date + 1 AS end_day,
             $3::date - ($4::date - $3::date + 1) AS previous_day
      FROM enterprises e JOIN users u ON u.id = $2 AND u.is_active
      LEFT JOIN enterprise_users eu ON eu.enterprise_id = e.id AND eu.user_id = u.id
      WHERE e.id = $1 AND e.is_active
        AND ((eu.is_active AND eu.role IN ('owner','admin','manager')) OR
             (eu.user_id IS NULL AND u.enterprise_id = e.id AND u.role IN ('restaurant_owner','admin')))
        AND ($5::uuid IS NULL OR EXISTS (
          SELECT 1 FROM restaurants WHERE id = $5 AND enterprise_id = e.id))
    ), candidates AS (
      SELECT DISTINCT p.order_id
      FROM scope s JOIN payments p ON p.enterprise_id = s.id
      WHERE p.status = 'completed'
        AND p.created_at >= (s.previous_day::timestamp AT TIME ZONE s.tz)
        AND p.created_at < (s.end_day::timestamp AT TIME ZONE s.tz)
    ), sales AS (
      -- Даже при повторной записи платежа за пределами периода чек учитывается
      -- только в день первой полной оплаты. Не смешиваем позиции и платежи.
      SELECT o.id, o.restaurant_id, o.customer_id, o.waiter_id, o.total, o.delivery_fee,
             (paid.created_at AT TIME ZONE s.tz)::date AS day, paid.payment_method
      FROM scope s JOIN orders o ON o.enterprise_id = s.id
      JOIN candidates c ON c.order_id = o.id
      JOIN restaurants r ON r.id = o.restaurant_id AND r.enterprise_id = s.id
      JOIN LATERAL (
        SELECT p.created_at, p.payment_method FROM payments p
        WHERE p.order_id = o.id AND p.enterprise_id = s.id AND p.status = 'completed'
          AND p.amount = o.total
        ORDER BY p.created_at, p.id LIMIT 1
      ) paid ON true
      WHERE ($5::uuid IS NULL OR r.id = $5)
        AND o.status NOT IN ('cancelled','draft')
        -- Веб-касса завершает payments, оставляя исходный orders.payment_status.
        AND o.payment_status IN ('pending','completed')
        AND o.refunded_amount = 0 AND o.total > 0
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.enterprise_id = s.id
                        AND (p.status = 'refunded' OR p.refund_amount > 0))
        AND paid.created_at >= (s.previous_day::timestamp AT TIME ZONE s.tz)
        AND paid.created_at < (s.end_day::timestamp AT TIME ZONE s.tz)
    ), period AS (
      SELECT * FROM sales WHERE day >= $3::date
    ), totals AS (
      SELECT day >= $3::date AS active, json_build_object('revenue', sum(total), 'count', count(*),
             'avg', round(avg(total), 2)) AS summary FROM sales GROUP BY 1
    ), days AS (
      SELECT to_char(d.day, 'YYYY-MM-DD') AS date, coalesce(sum(p.total),0) AS revenue,
             count(p.id) AS count, coalesce(round(avg(p.total),2),0) AS avg
      FROM (SELECT $3::date + i AS day FROM generate_series(0, $4::date - $3::date) i) d
      LEFT JOIN period p USING (day) GROUP BY d.day
    ), methods AS (
      SELECT payment_method AS name, sum(total) AS amount FROM period GROUP BY payment_method
    ), products AS (
      -- Сумма строк до скидки на весь заказ, включая модификаторы.
      SELECT m.name, sum(i.quantity) AS qty, sum(i.subtotal) AS amount
      FROM period p JOIN order_items i ON i.order_id = p.id
      JOIN menu_items m ON m.id = i.menu_item_id AND m.enterprise_id = $1 AND m.restaurant_id = p.restaurant_id
      GROUP BY m.name
    ), guests AS (
      SELECT u.id, count(*) AS visits FROM period p JOIN users u ON u.id = p.customer_id AND u.enterprise_id = $1
      GROUP BY u.id
    ), staff AS (
      SELECT concat_ws(' ', u.first_name, u.last_name) AS name, sum(p.total) AS amount
      FROM period p JOIN users u ON u.id = p.waiter_id AND u.enterprise_id = $1 GROUP BY u.id
    ), services AS (
      SELECT 'Доставка' AS name, count(*) AS qty, sum(delivery_fee) AS amount
      FROM period WHERE delivery_fee > 0 HAVING count(*) > 0
    )
    SELECT json_build_object(
      'current', coalesce((SELECT summary FROM totals WHERE active), empty.summary),
      'previous', coalesce((SELECT summary FROM totals WHERE NOT active), empty.summary),
      'days', (SELECT json_agg(days ORDER BY date) FROM days),
      'payments', coalesce((SELECT json_agg(methods ORDER BY amount DESC, name) FROM methods), '[]'),
      'products', coalesce((SELECT json_agg(products ORDER BY amount DESC, name) FROM products), '[]'),
      'visits', (SELECT json_build_object('unique', count(*), 'repeat', count(*) FILTER (WHERE visits > 1)) FROM guests),
      'staff', coalesce((SELECT json_agg(staff ORDER BY amount DESC, name) FROM staff), '[]'),
      'loyalty', (SELECT json_build_object('rating', round(avg(r.rating),2), 'count', count(*))
                  FROM period p JOIN reviews r ON r.order_id = p.id AND r.restaurant_id = p.restaurant_id),
      'services', coalesce((SELECT json_agg(services) FROM services), '[]')
    ) AS report FROM scope CROSS JOIN (SELECT json_build_object('revenue',0,'count',0,'avg',0) AS summary) empty
  `, [filter.enterpriseId, filter.userId, filter.from, filter.to, filter.restaurantId ?? null]);
  return rows[0]?.report;
}
