import pkg from 'pg';
const { Pool } = pkg;
import bcrypt from 'bcryptjs';
import { encryptSecret, decryptSecret } from '../utils/secrets';
import crypto from 'crypto';
import { config } from '../config';
import { subdomainFromName, isReservedSubdomain } from './tenant-domain.service';

export interface CreateOwnerInput {
  email: string;
  password: string;
  firstName: string;
  lastName?: string;
  phone?: string;
}

export interface Enterprise {
  entry_state?: string;
  id: string;
  name: string;
  legal_name?: string;
  tax_id?: string;
  phone?: string;
  email?: string;
  website?: string;
  logo_url?: string;
  subscription_plan: string;
  subscription_status: string;
  currency: string;
  timezone: string;
  language: string;
  business_type: string;
  subdomain?: string | null;
  connection_server?: 'main' | 'nuhov';
  features: any;
  is_active: boolean;
  is_demo: boolean;
  metadata: any;
  created_at: Date;
  updated_at: Date;
}

export interface EnterpriseUser {
  id: string;
  enterprise_id: string;
  user_id: string;
  role: 'owner' | 'admin' | 'manager' | 'employee' | 'viewer';
  permissions: any;
  is_active: boolean;
  joined_at: Date;
}

export interface CreateEnterpriseInput {
  name: string;
  legal_name?: string;
  tax_id?: string;
  phone?: string;
  email?: string;
  website?: string;
  subscription_plan?: string;
  currency?: string;
  timezone?: string;
  language?: string;
  business_type?: string;
  subdomain?: string | null;
  connection_server?: 'main' | 'nuhov';
}

export interface UpdateEnterpriseInput {
  name?: string;
  legal_name?: string;
  tax_id?: string;
  phone?: string;
  email?: string;
  website?: string;
  logo_url?: string;
  subscription_plan?: string;
  currency?: string;
  timezone?: string;
  language?: string;
  business_type?: string;
  subdomain?: string | null;
  connection_server?: 'main' | 'nuhov';
  features?: any;
  metadata?: any;
}

export class EnterpriseService {
  private pool: InstanceType<typeof Pool>;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  /**
   * Create a new enterprise
   */
  async createEnterprise(
    data: CreateEnterpriseInput,
    ownerId?: string
  ): Promise<Enterprise> {
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');

      // Create enterprise
      const enterpriseResult = await client.query(
        `INSERT INTO enterprises (
          name, legal_name, tax_id, phone, email, website,
          subscription_plan, currency, timezone, language, business_type, subdomain
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        RETURNING *`,
        [
          data.name,
          data.legal_name || null,
          data.tax_id || null,
          data.phone || null,
          data.email || null,
          data.website || null,
          data.subscription_plan || 'basic',
          data.currency || 'RUB',
          data.timezone || 'Europe/Moscow',
          data.language || 'ru',
          data.business_type || 'restaurant',
          data.subdomain ? data.subdomain.toLowerCase() : null
        ]
      );

      const enterprise = enterpriseResult.rows[0];

      // If owner is specified, add them to enterprise_users with owner role
      if (ownerId) {
        await client.query(
          `INSERT INTO enterprise_users (enterprise_id, user_id, role)
           VALUES ($1, $2, $3)`,
          [enterprise.id, ownerId, 'owner']
        );

        // Update user's primary enterprise_id
        await client.query(
          `UPDATE users SET enterprise_id = $1, is_enterprise_admin = true
           WHERE id = $2`,
          [enterprise.id, ownerId]
        );
      }

      await client.query('COMMIT');
      return enterprise;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Create an enterprise together with its owner user in one transaction.
   * Used by super-admins: the caller is NOT the owner, so a fresh owner
   * account is provisioned and linked as the enterprise owner.
   */
  async createEnterpriseWithOwner(
    enterpriseData: CreateEnterpriseInput,
    ownerData: CreateOwnerInput
  ): Promise<{ enterprise: Enterprise; owner: any }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // login ищет по email.toLowerCase() — нормализуем при создании,
      // иначе владелец с заглавными буквами в email не сможет войти
      const ownerEmail = ownerData.email.toLowerCase();
      const dup = await client.query('SELECT id FROM users WHERE email = $1', [ownerEmail]);
      if (dup.rows.length > 0) {
        throw Object.assign(new Error('Пользователь с таким email уже существует'), { statusCode: 409 });
      }

      // Поддомен у каждой организации: не задан — берём из названия, занятый —
      // с номером («kofeynya-104-2»). Без него адрес <sub>.food-flow.ru не появится.
      let subdomain = enterpriseData.subdomain ? enterpriseData.subdomain.toLowerCase() : '';
      if (subdomain && isReservedSubdomain(subdomain)) {
        throw Object.assign(new Error(`Поддомен «${subdomain}» служебный — выберите другой`), { statusCode: 400 });
      }
      if (!subdomain) subdomain = await this.uniqueSubdomain(client, subdomainFromName(enterpriseData.name) || 'org');

      const entResult = await client.query(
        `INSERT INTO enterprises (
          name, legal_name, tax_id, phone, email, website,
          subscription_plan, currency, timezone, language, business_type, subdomain, connection_server
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        RETURNING *`,
        [
          enterpriseData.name,
          enterpriseData.legal_name || null,
          enterpriseData.tax_id || null,
          enterpriseData.phone || null,
          enterpriseData.email || null,
          enterpriseData.website || null,
          enterpriseData.subscription_plan || 'basic',
          enterpriseData.currency || 'RUB',
          enterpriseData.timezone || 'Europe/Moscow',
          enterpriseData.language || 'ru',
          enterpriseData.business_type || 'restaurant',
          subdomain, enterpriseData.connection_server ?? 'main'
        ]
      );
      const enterprise = entResult.rows[0];

      const passwordHash = await bcrypt.hash(ownerData.password, config.bcrypt.saltRounds);
      const userResult = await client.query(
        `INSERT INTO users (email, password_hash, first_name, last_name, phone, role, enterprise_id, is_enterprise_admin)
         VALUES ($1, $2, $3, $4, $5, 'restaurant_owner', $6, true)
         RETURNING id, email, first_name, last_name, phone, role`,
        [
          ownerEmail,
          passwordHash,
          ownerData.firstName,
          ownerData.lastName || '',
          ownerData.phone || null,
          enterprise.id
        ]
      );
      const owner = userResult.rows[0];

      await client.query(
        `INSERT INTO enterprise_users (enterprise_id, user_id, role)
         VALUES ($1, $2, 'owner')`,
        [enterprise.id, owner.id]
      );

      await client.query('COMMIT');
      return { enterprise, owner };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Создать сотрудника предприятия (кассир, официант, повар и т.д.) вместе с логином.
   * Раньше добавить человека можно было только зная UUID уже зарегистрированного
   * пользователя — для заведения это нерабочий сценарий.
   *
   * Глобальная роль — 'customer' (обычный аккаунт платформы); все права
   * определяются ролью внутри предприятия (enterprise_users.role).
   */
  async createStaffUser(
    enterpriseId: string,
    data: { email: string; password: string; firstName: string; lastName?: string; phone?: string; role: string }
  ): Promise<any> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // login ищет по email.toLowerCase() — нормализуем, иначе сотрудник не войдёт
      const email = data.email.toLowerCase();
      const dup = await client.query('SELECT id FROM users WHERE email = $1', [email]);
      if (dup.rows.length > 0) {
        throw Object.assign(new Error('Пользователь с таким email уже существует'), { statusCode: 409 });
      }

      const ent = await client.query('SELECT id FROM enterprises WHERE id = $1', [enterpriseId]);
      if (ent.rows.length === 0) {
        throw Object.assign(new Error('Организация не найдена'), { statusCode: 404 });
      }

      const passwordHash = await bcrypt.hash(data.password, config.bcrypt.saltRounds);
      const userResult = await client.query(
        `INSERT INTO users (email, password_hash, first_name, last_name, phone, role, enterprise_id, is_enterprise_admin)
         VALUES ($1, $2, $3, $4, $5, 'customer', $6, false)
         RETURNING id, email, first_name, last_name, phone`,
        [email, passwordHash, data.firstName, data.lastName || '', data.phone || null, enterpriseId]
      );
      const user = userResult.rows[0];

      await client.query(
        `INSERT INTO enterprise_users (enterprise_id, user_id, role)
         VALUES ($1, $2, $3)`,
        [enterpriseId, user.id, data.role]
      );

      await client.query('COMMIT');
      return { ...user, enterpriseRole: data.role };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Создать кассира для режима кассы (cashier role + PIN).
   */
  async createCashier(
    enterpriseId: string,
    data: { email: string; password: string; firstName: string; lastName?: string; phone?: string; pin: string }
  ): Promise<any> {
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');

      // login ищет по email.toLowerCase() — нормализуем, иначе кассир не войдёт
      const email = data.email.toLowerCase();
      const dup = await client.query('SELECT id FROM users WHERE email = $1', [email]);
      if (dup.rows.length > 0) {
        throw Object.assign(new Error('Пользователь с таким email уже существует'), { statusCode: 409 });
      }

      const ent = await client.query('SELECT id FROM enterprises WHERE id = $1', [enterpriseId]);
      if (ent.rows.length === 0) {
        throw Object.assign(new Error('Организация не найдена'), { statusCode: 404 });
      }

      const passwordHash = await bcrypt.hash(data.password, config.bcrypt.saltRounds);
      // PIN пишется этой же вставкой: отдельное соединение UserService не видит
      // ещё не закоммиченного пользователя, отвечало «Кассир не найден» и
      // откатывало создание — кассира нельзя было завести вовсе
      if (await this.pinTaken(client, enterpriseId, data.pin)) {
        throw Object.assign(new Error('Этот PIN уже занят в организации — выберите другой'), { statusCode: 409 });
      }
      const pinHash = await bcrypt.hash(data.pin, config.bcrypt.saltRounds);
      const userResult = await client.query(
        `INSERT INTO users (email, password_hash, first_name, last_name, phone, role, enterprise_id, is_enterprise_admin, pin_hash, pin_encrypted)
         VALUES ($1, $2, $3, $4, $5, 'customer', $6, false, $7, $8)
         RETURNING id, email, first_name, last_name, phone`,
        [email, passwordHash, data.firstName, data.lastName || '', data.phone || null, enterpriseId, pinHash, encryptSecret(data.pin)]
      );
      const user = userResult.rows[0];

      await client.query(
        `INSERT INTO enterprise_users (enterprise_id, user_id, role) VALUES ($1, $2, 'cashier')`,
        [enterpriseId, user.id]
      );

      // Кадровая карточка — чтобы кассир сразу был виден в «Персонале»
      // (экран персонала читает staff_profiles, а не enterprise_users)
      await client.query(
        `INSERT INTO staff_profiles (user_id, enterprise_id, position) VALUES ($1, $2, 'cashier')`,
        [user.id, enterpriseId]
      );

      await client.query('COMMIT');
      return { ...user, enterpriseRole: 'cashier' };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /** Первый свободный вариант: base, base-2, base-3… */
  private async uniqueSubdomain(q: { query: (sql: string, p?: any[]) => Promise<any> }, base: string): Promise<string> {
    for (let i = 1; i <= 50; i++) {
      const suffix = i === 1 ? '' : `-${i}`;
      const candidate = base.slice(0, 63 - suffix.length).replace(/-+$/g, '') + suffix;
      const r = await q.query('SELECT 1 FROM enterprises WHERE subdomain = $1', [candidate]);
      if (!r.rows.length) return candidate;
    }
    return `${base.slice(0, 50)}-${crypto.randomBytes(3).toString('hex')}`;
  }

  /**
   * PIN уникален в организации: на кассе кассир вводит только PIN, и по нему
   * же определяется, кто вошёл. Два одинаковых PIN — продажи не на того.
   */
  private async pinTaken(q: { query: (sql: string, p?: any[]) => Promise<any> }, enterpriseId: string, pin: string, exceptUserId?: string): Promise<boolean> {
    const r = await q.query(
      // PIN-ы кассиров и администраторов не должны совпадать: иначе кассир
      // своим PIN-ом подтвердил бы себе же возврат как «администратор»
      `SELECT u.id, u.pin_hash FROM enterprise_users eu JOIN users u ON u.id = eu.user_id
        WHERE eu.enterprise_id = $1 AND eu.role IN ('cashier', 'owner', 'admin') AND u.pin_hash IS NOT NULL`,
      [enterpriseId]
    );
    for (const row of r.rows) {
      if (row.id === exceptUserId) continue;
      if (await bcrypt.compare(pin, row.pin_hash)) return true;
    }
    return false;
  }

  // ── Планшеты кассы ──────────────────────────────────────────────────────

  /** Привязывает планшет к кассе. Токен отдаётся один раз, в базе — только sha256. */
  async bindCashDevice(enterpriseId: string, registerId: string, createdBy: string, name?: string): Promise<any> {
    const reg = await this.pool.query(
      'SELECT id, name, restaurant_id, status FROM cash_registers WHERE id = $1 AND enterprise_id = $2',
      [registerId, enterpriseId]
    );
    if (!reg.rows[0]) throw Object.assign(new Error('Касса не найдена в этой организации'), { statusCode: 404 });
    const token = crypto.randomBytes(32).toString('hex');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const r = await this.pool.query(
      `INSERT INTO cash_register_devices (enterprise_id, register_id, name, token_hash, created_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, name, created_at`,
      [enterpriseId, registerId, (name || 'Планшет').slice(0, 100), hash, createdBy]
    );
    return { device: { ...r.rows[0], register: reg.rows[0] }, deviceToken: token };
  }

  async listCashDevices(enterpriseId: string): Promise<any[]> {
    const r = await this.pool.query(
      `SELECT d.id, d.name, d.register_id, r.name AS register_name, d.last_used_at, d.created_at,
              d.locked_until > NOW() AS locked
         FROM cash_register_devices d JOIN cash_registers r ON r.id = d.register_id
        WHERE d.enterprise_id = $1 AND d.revoked_at IS NULL
        ORDER BY d.created_at`,
      [enterpriseId]
    );
    return r.rows;
  }

  async revokeCashDevice(enterpriseId: string, deviceId: string): Promise<boolean> {
    const r = await this.pool.query(
      `UPDATE cash_register_devices SET revoked_at = NOW()
        WHERE id = $1 AND enterprise_id = $2 AND revoked_at IS NULL RETURNING id`,
      [deviceId, enterpriseId]
    );
    return r.rows.length > 0;
  }

  /**
   * PIN кассиру, заведённому через «Персонал»: там PIN не задаётся, и без него
   * кассир не войдёт в режим кассы. Только кассир этой же организации.
   */
  /**
   * Свой PIN владельца/админа — им он подтверждает возвраты и правку чеков
   * на кассе. Задаёт только сам себе: чужой PIN админа никто не назначает.
   */
  async setOwnApprovalPin(enterpriseId: string, userId: string, pin: string): Promise<boolean> {
    if (await this.pinTaken(this.pool, enterpriseId, pin, userId)) {
      throw Object.assign(new Error('Этот PIN уже занят в организации — выберите другой'), { statusCode: 409 });
    }
    const pinHash = await bcrypt.hash(pin, config.bcrypt.saltRounds);
    const r = await this.pool.query(
      `UPDATE users u SET pin_hash = $1, pin_encrypted = $4, updated_at = CURRENT_TIMESTAMP
         FROM enterprise_users eu
        WHERE u.id = $2 AND eu.user_id = u.id AND eu.enterprise_id = $3 AND eu.role IN ('owner', 'admin')
        RETURNING u.id`,
      [pinHash, userId, enterpriseId, encryptSecret(pin)]
    );
    return r.rows.length > 0;
  }

  async hasOwnApprovalPin(userId: string): Promise<boolean> {
    const r = await this.pool.query('SELECT pin_hash IS NOT NULL AS has FROM users WHERE id = $1', [userId]);
    return !!r.rows[0]?.has;
  }

  /** Свой PIN подтверждения открытым текстом — только для показа хозяину PIN. */
  async getOwnApprovalPin(userId: string): Promise<string | null> {
    const r = await this.pool.query('SELECT pin_encrypted FROM users WHERE id = $1', [userId]);
    return this.revealPin(r.rows[0]?.pin_encrypted);
  }

  /** null — PIN не задан или задан до появления копии (миграция 055). */
  private revealPin(enc: string | null | undefined): string | null {
    if (!enc) return null;
    try { return decryptSecret(enc); } catch { return null; }
  }

  /**
   * PIN сотруднику организации. roles — каким ролям вызывающий вправе его
   * задавать (решает роут): кассиру PIN нужен для входа на планшете, админу —
   * для подтверждения возвратов на кассе.
   */
  async setCashierPin(enterpriseId: string, userId: string, pin: string, roles: string[] = ['cashier']): Promise<boolean> {
    if (await this.pinTaken(this.pool, enterpriseId, pin, userId)) {
      throw Object.assign(new Error('Этот PIN уже занят в организации — выберите другой'), { statusCode: 409 });
    }
    const pinHash = await bcrypt.hash(pin, config.bcrypt.saltRounds);
    const r = await this.pool.query(
      `UPDATE users u SET pin_hash = $1, pin_encrypted = $4, updated_at = CURRENT_TIMESTAMP
         FROM enterprise_users eu
        WHERE u.id = $2 AND eu.user_id = u.id AND eu.enterprise_id = $3 AND eu.role = ANY($5::text[])
        RETURNING u.id`,
      [pinHash, userId, enterpriseId, encryptSecret(pin), roles]
    );
    return r.rows.length > 0;
  }

  /** Роль сотрудника в организации (enterprise_users.role) или null. */
  async getMemberRole(enterpriseId: string, userId: string): Promise<string | null> {
    const r = await this.pool.query(
      'SELECT role FROM enterprise_users WHERE enterprise_id = $1 AND user_id = $2 AND is_active = true',
      [enterpriseId, userId]
    );
    return r.rows[0]?.role ?? null;
  }

  /** Список кассиров предприятия (role = cashier) */
  async listCashiers(enterpriseId: string): Promise<any[]> {
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `SELECT u.id, u.email, u.first_name, u.last_name, u.phone,
                eu.role, eu.is_active, u.is_active AS user_active,
                u.pin_hash IS NOT NULL AS has_pin, u.pin_encrypted
         FROM enterprise_users eu
         JOIN users u ON u.id = eu.user_id
         WHERE eu.enterprise_id = $1 AND eu.role = 'cashier'
         ORDER BY u.last_name NULLS LAST, u.first_name NULLS LAST`,
        [enterpriseId]
      );
      return result.rows.map((row) => ({
        id: row.id,
        email: row.email,
        firstName: row.first_name,
        lastName: row.last_name,
        phone: row.phone,
        isActive: row.is_active && row.user_active,
        // Хеш наружу не отдаём. PIN — расшифрованная копия: список кассиров
        // видят только владелец и админ организации (проверка в роуте)
        hasPin: row.has_pin,
        pin: row.has_pin ? this.revealPin(row.pin_encrypted) : null,
      }));
    } finally {
      client.release();
    }
  }

  /**
   * Организация по адресу: из host берём первую метку (jezva.food-flow.ru → jezva)
   * и ищем по ней. Голый домен, www и IP поддоменами не считаем.
   */
  async getEnterpriseByHost(host: string): Promise<Enterprise | null> {
    if (!host) return null;
    const hostname = host.split(',')[0].trim().toLowerCase().split(':')[0];
    if (!hostname || /^[0-9.]+$/.test(hostname)) return null;

    const labels = hostname.split('.');
    // нужен хотя бы <label>.<domain>.<tld>
    if (labels.length < 3) return null;
    const label = labels[0];
    if (!label || label === 'www') return null;

    const result = await this.pool.query(
      'SELECT * FROM enterprises WHERE subdomain = $1 AND is_active = true',
      [label]
    );
    return result.rows[0] || null;
  }

  /**
   * Get enterprise by ID
   */
  async getEnterpriseById(enterpriseId: string): Promise<Enterprise | null> {
    const result = await this.pool.query(
      'SELECT * FROM enterprises WHERE id = $1',
      [enterpriseId]
    );

    return result.rows[0] || null;
  }

  /**
   * Get all enterprises (admin only)
   */
  async getAllEnterprises(
    limit: number = 50,
    offset: number = 0
  ): Promise<{ enterprises: Enterprise[]; total: number }> {
    const countResult = await this.pool.query(
      'SELECT COUNT(*) FROM enterprises'
    );

    const result = await this.pool.query(
      `SELECT * FROM enterprises
       ORDER BY created_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );

    return {
      enterprises: result.rows,
      total: parseInt(countResult.rows[0].count)
    };
  }

  /**
   * Update enterprise
   */
  async updateEnterprise(
    enterpriseId: string,
    data: UpdateEnterpriseInput,
    superAdmin = false
  ): Promise<Enterprise> {
    if (data.connection_server !== undefined) {
      if (!superAdmin) throw Object.assign(new Error('Только супер-администратор'), {statusCode:403});
      if (!['main','nuhov'].includes(data.connection_server)) {
        throw Object.assign(new Error('Неизвестный сервер'), {statusCode:400});
      }
    }
    // Whitelist updatable columns — keys go straight into SQL, so never
    // interpolate arbitrary request-body keys (SQL injection).
    const ALLOWED_COLUMNS = [
      'name', 'legal_name', 'tax_id', 'phone', 'email', 'website', 'logo_url',
      'subscription_plan', 'currency', 'timezone', 'language', 'business_type',
      'subdomain', 'features', 'metadata', 'connection_server'
    ];

    const fields: string[] = [];
    const values: any[] = [];
    let paramCount = 1;

    Object.entries(data).forEach(([key, rawValue]) => {
      // Поддомен — DNS-метка: нормализуем регистр, пустую строку считаем «снять адрес»
      const value = key === 'subdomain' && typeof rawValue === 'string'
        ? (rawValue.trim().toLowerCase() || null)
        : rawValue;
      if (key === 'subdomain' && typeof value === 'string' && isReservedSubdomain(value)) {
        throw Object.assign(new Error(`Поддомен «${value}» служебный — выберите другой`), { statusCode: 400 });
      }
      if (value !== undefined && ALLOWED_COLUMNS.includes(key)) {
        fields.push(`${key} = $${paramCount}`);
        values.push(value);
        paramCount++;
      }
    });

    if (fields.length === 0) {
      throw new Error('No fields to update');
    }

    values.push(enterpriseId);

    const result = await this.pool.query(
      `UPDATE enterprises
       SET ${fields.join(', ')}, updated_at = CURRENT_TIMESTAMP
       WHERE id = $${paramCount}
       RETURNING *`,
      values
    );

    if (result.rows.length === 0) {
      throw new Error('Enterprise not found');
    }

    return result.rows[0];
  }

  /**
   * Delete enterprise (soft delete by setting is_active to false)
   */
  async deleteEnterprise(enterpriseId: string): Promise<void> {
    await this.pool.query(
      'UPDATE enterprises SET is_active = false WHERE id = $1',
      [enterpriseId]
    );
  }

  /**
   * Get user's enterprises
   */
  async getUserEnterprises(userId: string): Promise<any[]> {
    const result = await this.pool.query(
      'SELECT * FROM get_user_enterprises($1)',
      [userId]
    );

    return result.rows;
  }

  /**
   * Check if user has access to enterprise
   */
  async checkUserAccess(
    userId: string,
    enterpriseId: string
  ): Promise<boolean> {
    const result = await this.pool.query(
      'SELECT check_enterprise_access($1, $2) as has_access',
      [userId, enterpriseId]
    );

    return result.rows[0]?.has_access || false;
  }

  /**
   * Add user to enterprise
   */
  async addUserToEnterprise(
    enterpriseId: string,
    userId: string,
    role: string = 'employee',
    permissions: any = {}
  ): Promise<EnterpriseUser> {
    const result = await this.pool.query(
      `INSERT INTO enterprise_users (enterprise_id, user_id, role, permissions)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (enterprise_id, user_id) DO UPDATE
       SET role = $3, permissions = $4, is_active = true
       RETURNING *`,
      [enterpriseId, userId, role, JSON.stringify(permissions)]
    );

    return result.rows[0];
  }

  /**
   * Remove user from enterprise
   */
  async removeUserFromEnterprise(
    enterpriseId: string,
    userId: string
  ): Promise<void> {
    await this.pool.query(
      `UPDATE enterprise_users
       SET is_active = false
       WHERE enterprise_id = $1 AND user_id = $2`,
      [enterpriseId, userId]
    );
  }

  /**
   * Get enterprise users
   */
  async getEnterpriseUsers(enterpriseId: string): Promise<any[]> {
    const result = await this.pool.query(
      `SELECT
        eu.*,
        u.email,
        u.first_name,
        u.last_name,
        u.phone,
        u.is_active as user_is_active
       FROM enterprise_users eu
       INNER JOIN users u ON eu.user_id = u.id
       WHERE eu.enterprise_id = $1 AND eu.is_active = true
       ORDER BY eu.joined_at DESC`,
      [enterpriseId]
    );

    return result.rows;
  }

  /**
   * Update user role in enterprise
   */
  async updateUserRole(
    enterpriseId: string,
    userId: string,
    role: string,
    permissions?: any
  ): Promise<EnterpriseUser> {
    const query = permissions
      ? `UPDATE enterprise_users
         SET role = $3, permissions = $4
         WHERE enterprise_id = $1 AND user_id = $2
         RETURNING *`
      : `UPDATE enterprise_users
         SET role = $3
         WHERE enterprise_id = $1 AND user_id = $2
         RETURNING *`;

    const params = permissions
      ? [enterpriseId, userId, role, JSON.stringify(permissions)]
      : [enterpriseId, userId, role];

    const result = await this.pool.query(query, params);

    if (result.rows.length === 0) {
      throw new Error('User not found in enterprise');
    }

    return result.rows[0];
  }

  /**
   * Get enterprise statistics
   */
  async getEnterpriseStats(enterpriseId: string): Promise<any> {
    const stats = await this.pool.query(
      `SELECT
        (SELECT COUNT(*) FROM users WHERE enterprise_id = $1) as total_users,
        (SELECT COUNT(*) FROM restaurants WHERE enterprise_id = $1) as total_restaurants,
        (SELECT COUNT(*) FROM orders WHERE enterprise_id = $1) as total_orders,
        (SELECT COUNT(*) FROM orders WHERE enterprise_id = $1 AND status = 'completed') as completed_orders,
        (SELECT COALESCE(SUM(total), 0) FROM orders WHERE enterprise_id = $1 AND status = 'completed') as total_revenue
      `,
      [enterpriseId]
    );

    return stats.rows[0];
  }

  // ── Super-admin management ────────────────────────────────────────────────

  /** Владелец предприятия (для сброса пароля / impersonation). */
  async getEnterpriseOwner(enterpriseId: string): Promise<{ userId: string; email: string; firstName: string } | null> {
    const r = await this.pool.query(
      `SELECT u.id, u.email, u.first_name
       FROM enterprise_users eu JOIN users u ON u.id = eu.user_id
       WHERE eu.enterprise_id = $1 AND eu.role = 'owner'
       ORDER BY eu.joined_at ASC LIMIT 1`,
      [enterpriseId]
    );
    if (r.rows.length === 0) return null;
    return { userId: r.rows[0].id, email: r.rows[0].email, firstName: r.rows[0].first_name };
  }

  /** Пользователи предприятия (для панели супер-админа). */
  async listEnterpriseMembers(enterpriseId: string): Promise<any[]> {
    const r = await this.pool.query(
      `SELECT u.id, u.email, u.first_name, u.last_name, u.is_active, eu.role AS enterprise_role
       FROM enterprise_users eu JOIN users u ON u.id = eu.user_id
       WHERE eu.enterprise_id = $1
       ORDER BY (eu.role = 'owner') DESC, u.email ASC`,
      [enterpriseId]
    );
    return r.rows;
  }

  /** Сброс пароля пользователю. Проверяет принадлежность предприятию. */
  async resetMemberPassword(enterpriseId: string, userId: string, newPassword: string): Promise<boolean> {
    const belongs = await this.pool.query(
      'SELECT 1 FROM enterprise_users WHERE enterprise_id = $1 AND user_id = $2',
      [enterpriseId, userId]
    );
    if (belongs.rows.length === 0) return false;
    const hash = await bcrypt.hash(newPassword, config.bcrypt.saltRounds);
    await this.pool.query(
      'UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [hash, userId]
    );
    return true;
  }

  /**
   * Смена пароля сотруднику владельцем/админом организации. Пароль владельца
   * так не меняется — иначе админ мог бы перехватить учётку владельца.
   * Все входы сотрудника (refresh-токены) гасятся: старый пароль, кем-то
   * подсмотренный, перестаёт давать доступ сразу, а не через 30 дней.
   */
  async setStaffPassword(enterpriseId: string, userId: string, password: string): Promise<'ok' | 'not_found' | 'owner'> {
    const m = await this.pool.query(
      'SELECT role FROM enterprise_users WHERE enterprise_id = $1 AND user_id = $2',
      [enterpriseId, userId]
    );
    if (!m.rows[0]) return 'not_found';
    if (m.rows[0].role === 'owner') return 'owner';
    const hash = await bcrypt.hash(password, config.bcrypt.saltRounds);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP
          WHERE id = $2
            AND EXISTS (SELECT 1 FROM enterprise_users eu
                         WHERE eu.enterprise_id = $3 AND eu.user_id = $2 AND eu.role <> 'owner')`,
        [hash, userId, enterpriseId]
      );
      await client.query(
        'UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
        [userId]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    return 'ok';
  }

  /** Активация/деактивация пользователя предприятия. */
  async setMemberActive(enterpriseId: string, userId: string, isActive: boolean): Promise<boolean> {
    const r = await this.pool.query(
      `UPDATE users SET is_active = $3, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND EXISTS (SELECT 1 FROM enterprise_users WHERE enterprise_id = $1 AND user_id = $2)`,
      [enterpriseId, userId, isActive]
    );
    return (r.rowCount ?? 0) > 0;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export default EnterpriseService;
