import pkg from 'pg';
const { Pool } = pkg;

export interface CreateCategoryInput {
  name: string;
  description?: string;
  displayOrder?: number;
}

export interface CreateMenuItemInput {
  categoryId?: string;
  name: string;
  description?: string;
  price: number;
  imageUrl?: string | null;
  /** Значок, пока нет фото: pizza | burger | roll | soup | salad | coffee | cake | drink */
  icon?: string | null;
  /** Цвет плашки значка: green | tomato | yellow | cream */
  iconColor?: string | null;
  isVegetarian?: boolean;
  isVegan?: boolean;
  isGlutenFree?: boolean;
  calories?: number;
  preparationTime?: number;
  sku?: string;
  costPrice?: number;
  taxRate?: number;
  unit?: string;
  weightGrams?: number;
  /** Разрешения скидок (миграция 066): по карте лояльности и акции — отдельно */
  loyaltyDiscountAllowed?: boolean;
  promoDiscountAllowed?: boolean;
  /** Устаревшее (065): true = обе скидки запрещены. Понимается ради открытых старых вкладок */
  noDiscount?: boolean;
}

export interface CreateModifierInput {
  name: string;
  modifierGroup?: string;
  priceAdjustment?: number;
  isDefault?: boolean;
  // Складской учёт модификатора (миграция 034). Способы взаимоисключающи:
  // либо прямая позиция склада, либо техкарта своего полуфабриката.
  inventoryItemId?: string | null;
  techCardId?: string | null;
  quantity?: number | null;
  // Выбор сорта (миграция 064): «на Эфиопии» — списать ингредиент техкарты
  // varietyItemId из партий сорта variety. Задаются только парой.
  varietyItemId?: string | null;
  variety?: string | null;
}

/**
 * Разрешения скидок блюда из тела запроса. Новые поля важнее устаревшего
 * noDiscount (true = обе запрещены, false = обе разрешены). Не указано — undefined.
 */
export function discountFlags(data: { loyaltyDiscountAllowed?: boolean; promoDiscountAllowed?: boolean; noDiscount?: boolean }):
    { loyalty?: boolean; promo?: boolean } {
  const legacy = typeof data.noDiscount === 'boolean' ? !data.noDiscount : undefined;
  return {
    loyalty: typeof data.loyaltyDiscountAllowed === 'boolean' ? data.loyaltyDiscountAllowed : legacy,
    promo: typeof data.promoDiscountAllowed === 'boolean' ? data.promoDiscountAllowed : legacy
  };
}

export class MenuService {
  private pool: InstanceType<typeof Pool>;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  // ========== CATEGORIES ==========

  async getCategories(restaurantId: string): Promise<any[]> {
    const result = await this.pool.query(
      `SELECT * FROM menu_categories
       WHERE restaurant_id = $1 AND is_active = true
       ORDER BY display_order ASC, name ASC`,
      [restaurantId]
    );
    return result.rows;
  }

  async createCategory(restaurantId: string, data: CreateCategoryInput, enterpriseId?: string): Promise<any> {
    const result = await this.pool.query(
      `INSERT INTO menu_categories (restaurant_id, name, description, display_order, enterprise_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [restaurantId, data.name, data.description || null, data.displayOrder || 0, enterpriseId || null]
    );
    return result.rows[0];
  }

  async updateCategory(categoryId: string, data: Partial<CreateCategoryInput> & { isActive?: boolean }, enterpriseId?: string): Promise<any> {
    const fields: string[] = [];
    const values: any[] = [];
    let p = 1;

    if (data.name !== undefined) { fields.push(`name = $${p++}`); values.push(data.name); }
    if (data.description !== undefined) { fields.push(`description = $${p++}`); values.push(data.description); }
    if (data.displayOrder !== undefined) { fields.push(`display_order = $${p++}`); values.push(data.displayOrder); }
    if (data.isActive !== undefined) { fields.push(`is_active = $${p++}`); values.push(data.isActive); }

    if (fields.length === 0) return null;

    values.push(categoryId);
    let where = `id = $${p++}`;
    if (enterpriseId) { where += ` AND enterprise_id = $${p++}`; values.push(enterpriseId); }
    const result = await this.pool.query(
      `UPDATE menu_categories SET ${fields.join(', ')} WHERE ${where} RETURNING *`,
      values
    );
    return result.rows[0] || null;
  }

  async deleteCategory(categoryId: string, enterpriseId?: string): Promise<boolean> {
    const conditions = ['id = $1'];
    const values: any[] = [categoryId];
    if (enterpriseId) { conditions.push('enterprise_id = $2'); values.push(enterpriseId); }
    const result = await this.pool.query(
      `UPDATE menu_categories SET is_active = false WHERE ${conditions.join(' AND ')}`,
      values
    );
    return (result.rowCount ?? 0) > 0;
  }

  // ========== MENU ITEMS ==========

  async getItems(restaurantId: string, categoryId?: string): Promise<any[]> {
    let query = `SELECT mi.*, mc.name as category_name
       FROM menu_items mi
       LEFT JOIN menu_categories mc ON mc.id = mi.category_id
       WHERE mi.restaurant_id = $1 AND mi.deleted_at IS NULL`;
    const values: any[] = [restaurantId];

    if (categoryId) {
      query += ' AND mi.category_id = $2';
      values.push(categoryId);
    }

    query += ' ORDER BY mc.display_order ASC, mi.name ASC';
    const result = await this.pool.query(query, values);
    return result.rows;
  }

  async getItemById(itemId: string): Promise<any> {
    const result = await this.pool.query(
      `SELECT mi.*, mc.name as category_name
       FROM menu_items mi
       LEFT JOIN menu_categories mc ON mc.id = mi.category_id
       WHERE mi.id = $1 AND mi.deleted_at IS NULL`,
      [itemId]
    );
    return result.rows[0] || null;
  }

  /** Точка принадлежит предприятию — иначе блюдо уехало бы в чужое меню. */
  async restaurantBelongs(restaurantId: string, enterpriseId: string): Promise<boolean> {
    const r = await this.pool.query('SELECT 1 FROM restaurants WHERE id = $1 AND enterprise_id = $2', [restaurantId, enterpriseId]);
    return r.rows.length > 0;
  }

  async createItem(restaurantId: string, data: CreateMenuItemInput, enterpriseId?: string): Promise<any> {
    const result = await this.pool.query(
      `INSERT INTO menu_items (
        restaurant_id, category_id, name, description, price, image_url,
        is_vegetarian, is_vegan, is_gluten_free, calories, preparation_time,
        sku, cost_price, tax_rate, unit, weight_grams, enterprise_id, icon, icon_color,
        loyalty_discount_allowed, promo_discount_allowed
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
      RETURNING *`,
      [
        restaurantId,
        data.categoryId || null,
        data.name,
        data.description || null,
        data.price,
        data.imageUrl || null,
        data.isVegetarian || false,
        data.isVegan || false,
        data.isGlutenFree || false,
        data.calories || null,
        data.preparationTime || null,
        data.sku || null,
        data.costPrice || null,
        data.taxRate || 0,
        data.unit || 'шт',
        data.weightGrams || null,
        enterpriseId || null,
        data.icon || null,
        data.iconColor || null,
        discountFlags(data).loyalty ?? true,
        discountFlags(data).promo ?? true
      ]
    );
    return result.rows[0];
  }

  async updateItem(itemId: string, data: Partial<CreateMenuItemInput> & { isAvailable?: boolean }, enterpriseId?: string): Promise<any> {
    const fieldMap: Record<string, string> = {
      categoryId: 'category_id', name: 'name', description: 'description',
      price: 'price', imageUrl: 'image_url', isAvailable: 'is_available',
      isVegetarian: 'is_vegetarian', isVegan: 'is_vegan', isGlutenFree: 'is_gluten_free',
      calories: 'calories', preparationTime: 'preparation_time',
      sku: 'sku', costPrice: 'cost_price', taxRate: 'tax_rate',
      unit: 'unit', weightGrams: 'weight_grams',
      icon: 'icon', iconColor: 'icon_color'
    };

    const fields: string[] = [];
    const values: any[] = [];
    let p = 1;

    for (const [key, dbCol] of Object.entries(fieldMap)) {
      if ((data as any)[key] !== undefined) {
        fields.push(`${dbCol} = $${p++}`);
        values.push((data as any)[key]);
      }
    }
    const flags = discountFlags(data);
    if (flags.loyalty !== undefined) { fields.push(`loyalty_discount_allowed = $${p++}`); values.push(flags.loyalty); }
    if (flags.promo !== undefined) { fields.push(`promo_discount_allowed = $${p++}`); values.push(flags.promo); }

    if (fields.length === 0) return null;

    values.push(itemId);
    let where = `id = $${p++}`;
    if (enterpriseId) { where += ` AND enterprise_id = $${p++}`; values.push(enterpriseId); }
    const result = await this.pool.query(
      `UPDATE menu_items SET ${fields.join(', ')} WHERE ${where} RETURNING *`,
      values
    );
    return result.rows[0] || null;
  }

  /**
   * Удаление блюда — мягкое (deleted_at), как в «Номенклатуре». Жёсткий DELETE
   * падал на проданных блюдах (order_items ссылается на menu_items) с 500, а у
   * непроданных каскадом стирал техкарты с историей рецептуры.
   */
  async deleteItem(itemId: string, enterpriseId?: string): Promise<boolean> {
    const conditions = ['id = $1', 'deleted_at IS NULL'];
    const values: any[] = [itemId];
    if (enterpriseId) { conditions.push('enterprise_id = $2'); values.push(enterpriseId); }
    const result = await this.pool.query(
      `UPDATE menu_items SET deleted_at = CURRENT_TIMESTAMP, is_available = false, updated_at = CURRENT_TIMESTAMP
        WHERE ${conditions.join(' AND ')}`,
      values
    );
    return (result.rowCount ?? 0) > 0;
  }

  // ========== MODIFIERS ==========

  async getModifiers(menuItemId: string): Promise<any[]> {
    // Имена источника расхода нужны, чтобы экран показывал «что списывается»,
    // а не голый UUID: иначе настроенный учёт невозможно проверить глазами.
    const result = await this.pool.query(
      `SELECT m.*,
              ii.name AS inventory_item_name,
              ii.unit AS inventory_item_unit,
              tc.name AS tech_card_name,
              vi.name AS variety_item_name
         FROM menu_item_modifiers m
         LEFT JOIN inventory_items ii ON ii.id = m.inventory_item_id
         LEFT JOIN tech_cards tc ON tc.id = m.tech_card_id
         LEFT JOIN inventory_items vi ON vi.id = m.variety_item_id
        WHERE m.menu_item_id = $1 AND m.is_available = true
        ORDER BY m.modifier_group ASC, m.display_order ASC`,
      [menuItemId]
    );
    return result.rows;
  }

  async createModifier(menuItemId: string, data: CreateModifierInput, enterpriseId?: string): Promise<any> {
    const result = await this.pool.query(
      `INSERT INTO menu_item_modifiers (menu_item_id, name, modifier_group, price_adjustment, is_default, enterprise_id,
         inventory_item_id, tech_card_id, quantity, variety_item_id, variety)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        menuItemId, data.name, data.modifierGroup || null, data.priceAdjustment || 0,
        data.isDefault || false, enterpriseId || null,
        data.inventoryItemId || null, data.techCardId || null,
        data.quantity ?? null,
        (data.variety || '').trim() ? data.varietyItemId || null : null,
        data.varietyItemId ? (data.variety || '').trim() || null : null
      ]
    );
    return result.rows[0];
  }

  async updateModifier(modifierId: string, data: Partial<CreateModifierInput> & { isAvailable?: boolean }, enterpriseId?: string): Promise<any> {
    const fields: string[] = [];
    const values: any[] = [];
    let p = 1;

    if (data.name !== undefined) { fields.push(`name = $${p++}`); values.push(data.name); }
    if (data.modifierGroup !== undefined) { fields.push(`modifier_group = $${p++}`); values.push(data.modifierGroup); }
    if (data.priceAdjustment !== undefined) { fields.push(`price_adjustment = $${p++}`); values.push(data.priceAdjustment); }
    if (data.isDefault !== undefined) { fields.push(`is_default = $${p++}`); values.push(data.isDefault); }
    if (data.isAvailable !== undefined) { fields.push(`is_available = $${p++}`); values.push(data.isAvailable); }
    // Складская связь. Присвоение одного источника обнуляет другой: без этого
    // переключение «позиция склада → техкарта» упёрлось бы в CHECK, который
    // запрещает оба источника разом.
    if (data.inventoryItemId !== undefined) {
      fields.push(`inventory_item_id = $${p++}`); values.push(data.inventoryItemId || null);
      if (data.techCardId === undefined && data.inventoryItemId) fields.push(`tech_card_id = NULL`);
    }
    if (data.techCardId !== undefined) {
      fields.push(`tech_card_id = $${p++}`); values.push(data.techCardId || null);
      if (data.inventoryItemId === undefined && data.techCardId) fields.push(`inventory_item_id = NULL`);
    }
    if (data.quantity !== undefined) { fields.push(`quantity = $${p++}`); values.push(data.quantity ?? null); }
    // Сорт — только парой: пустой сорт или ингредиент снимают выбор целиком
    if (data.varietyItemId !== undefined || data.variety !== undefined) {
      const v = (data.variety || '').trim();
      const on = !!(data.varietyItemId && v);
      fields.push(`variety_item_id = $${p++}`); values.push(on ? data.varietyItemId : null);
      fields.push(`variety = $${p++}`); values.push(on ? v : null);
    }

    if (fields.length === 0) return null;

    values.push(modifierId);
    let where = `id = $${p++}`;
    if (enterpriseId) { where += ` AND enterprise_id = $${p++}`; values.push(enterpriseId); }
    const result = await this.pool.query(
      `UPDATE menu_item_modifiers SET ${fields.join(', ')} WHERE ${where} RETURNING *`,
      values
    );
    return result.rows[0] || null;
  }

  // Проверка, что указанный источник расхода принадлежит тому же предприятию.
  // Без неё модификатор можно привязать к складу или техкарте ЧУЖОЙ
  // организации: при продаже списание ушло бы с чужого склада.
  async modifierSourceBelongsTo(
    source: { inventoryItemId?: string | null; techCardId?: string | null; varietyItemId?: string | null },
    enterpriseId: string
  ): Promise<{ ok: boolean; reason?: string }> {
    if (source.inventoryItemId) {
      const r = await this.pool.query(
        `SELECT 1 FROM inventory_items WHERE id = $1 AND enterprise_id = $2`,
        [source.inventoryItemId, enterpriseId]
      );
      if (r.rowCount === 0) return { ok: false, reason: 'Позиция склада не найдена в этом предприятии' };
    }
    if (source.techCardId) {
      const r = await this.pool.query(
        `SELECT 1 FROM tech_cards WHERE id = $1 AND enterprise_id = $2`,
        [source.techCardId, enterpriseId]
      );
      if (r.rowCount === 0) return { ok: false, reason: 'Техкарта не найдена в этом предприятии' };
    }
    if (source.varietyItemId) {
      const r = await this.pool.query(
        `SELECT 1 FROM inventory_items WHERE id = $1 AND enterprise_id = $2`,
        [source.varietyItemId, enterpriseId]
      );
      if (r.rowCount === 0) return { ok: false, reason: 'Ингредиент для выбора сорта не найден в этом предприятии' };
    }
    return { ok: true };
  }

  async deleteModifier(modifierId: string, enterpriseId?: string): Promise<boolean> {
    const conditions = ['id = $1'];
    const values: any[] = [modifierId];
    if (enterpriseId) { conditions.push('enterprise_id = $2'); values.push(enterpriseId); }
    const result = await this.pool.query(
      `DELETE FROM menu_item_modifiers WHERE ${conditions.join(' AND ')}`,
      values
    );
    return (result.rowCount ?? 0) > 0;
  }

  // ========== FULL MENU (nested) ==========

  async getFullMenu(restaurantId: string): Promise<any[]> {
    const categories = await this.getCategories(restaurantId);

    const items = await this.pool.query(
      `SELECT mi.*,
        COALESCE(
          json_agg(
            json_build_object(
              'id', m.id, 'name', m.name, 'modifierGroup', m.modifier_group,
              'priceAdjustment', m.price_adjustment, 'isDefault', m.is_default
            )
          ) FILTER (WHERE m.id IS NOT NULL), '[]'
        ) as modifiers
       FROM menu_items mi
       LEFT JOIN menu_item_modifiers m ON m.menu_item_id = mi.id AND m.is_available = true
       WHERE mi.restaurant_id = $1 AND mi.deleted_at IS NULL
       GROUP BY mi.id
       ORDER BY mi.name ASC`,
      [restaurantId]
    );

    const itemsByCategory = new Map<string | null, any[]>();
    for (const item of items.rows) {
      const catId = item.category_id;
      if (!itemsByCategory.has(catId)) {
        itemsByCategory.set(catId, []);
      }
      itemsByCategory.get(catId)!.push(item);
    }

    return categories.map(cat => ({
      ...cat,
      items: itemsByCategory.get(cat.id) || []
    }));
  }

  // ========== STOP-LIST ==========

  async stopMenuItem(itemId: string, reason: string, stoppedBy: string, stopUntil?: string, enterpriseId?: string): Promise<any> {
    const conditions = ['id = $1'];
    const values: any[] = [itemId];
    let p = 2;

    if (enterpriseId) {
      conditions.push(`enterprise_id = $${p++}`);
      values.push(enterpriseId);
    }

    const result = await this.pool.query(
      `UPDATE menu_items
       SET is_available = false,
           stop_reason = $${p++},
           stopped_at = NOW(),
           stop_until = $${p++},
           stopped_by = $${p++}
       WHERE ${conditions.join(' AND ')}
       RETURNING *`,
      [...values, reason, stopUntil || null, stoppedBy]
    );
    return result.rows[0] || null;
  }

  async unstopMenuItem(itemId: string, enterpriseId?: string): Promise<any> {
    const conditions = ['id = $1'];
    const values: any[] = [itemId];

    if (enterpriseId) {
      conditions.push('enterprise_id = $2');
      values.push(enterpriseId);
    }

    const result = await this.pool.query(
      `UPDATE menu_items
       SET is_available = true,
           stop_reason = NULL,
           stopped_at = NULL,
           stop_until = NULL,
           stopped_by = NULL
       WHERE ${conditions.join(' AND ')}
       RETURNING *`,
      values
    );
    return result.rows[0] || null;
  }

  async getStopList(restaurantId: string, enterpriseId?: string): Promise<any[]> {
    const conditions = ['restaurant_id = $1', 'is_available = false', 'stop_reason IS NOT NULL', 'deleted_at IS NULL'];
    const values: any[] = [restaurantId];
    let p = 2;

    if (enterpriseId) {
      conditions.push(`enterprise_id = $${p++}`);
      values.push(enterpriseId);
    }

    const result = await this.pool.query(
      `SELECT id, name, stop_reason, stopped_at, stop_until, stopped_by
       FROM menu_items
       WHERE ${conditions.join(' AND ')}
       ORDER BY stopped_at DESC`,
      values
    );
    return result.rows;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export default MenuService;
