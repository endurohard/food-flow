import { Router } from 'express';
import Joi from 'joi';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import pkg from 'pg';
const { Pool } = pkg;
import { EnterpriseService } from '../services/enterprise.service';
import {
  authenticateUser,
  enterpriseContext,
  requireEnterpriseRole,
  requirePermission,
  requireSuperAdmin
} from '../middleware/enterprise.middleware';
import { config } from '../config';
import { encryptSecret, maskSecret } from '../utils/secrets';
import { ensureSubdomainCertificate } from '../services/tenant-domain.service';
import { checkEntry } from '../services/tenant-entry';

// Запись уже зафиксирована. Не держим HTTP-ответ до конца долгого выпуска ACME.
async function requestCertificate(label?: string|null) {
  const pending = ensureSubdomainCertificate(label);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<{status:'pending'}>(resolve => {
      timer = setTimeout(() => resolve({status:'pending'}), 3000);
    })]);
  } finally { clearTimeout(timer); }
}

// Адрес ВАТС выдаётся в карточке портала и ОБЯЗАН содержать порт: клиентская
// библиотека дописывает :10150, если порта нет, и подключение уходит в пустоту.
const vatsSettingsSchema = Joi.object({
  vats_enabled: Joi.boolean().required(),
  vats_host: Joi.string().max(255).pattern(/^[a-z0-9.-]+:\d{2,5}$/i)
    .messages({ 'string.pattern.base': 'Адрес должен быть в виде host:port, например org.vats05.ru:443' })
    .allow('', null),
  // Пустая строка = «не менять». Иначе открытие формы и сохранение без ввода
  // пароля затирало бы сохранённый пароль, а маска уехала бы в базу.
  vats_password: Joi.string().max(255).allow('', null),
  vats_client_type: Joi.string().max(50).default('foodflow'),
  vats_protocol_version: Joi.number().integer().valid(1, 2).default(1)
});

const createEnterpriseSchema = Joi.object({
  connection_server: Joi.string().valid('main','nuhov').default('main'),
  name: Joi.string().min(1).max(200).required(),
  legal_name: Joi.string().max(200).allow('', null),
  tax_id: Joi.string().max(50).allow('', null),
  phone: Joi.string().max(20).allow('', null),
  email: Joi.string().email().allow('', null),
  website: Joi.string().max(200).allow('', null),
  business_type: Joi.string().valid('restaurant', 'cafe', 'coffee_shop', 'delivery', 'production').default('restaurant'),
  // DNS-метка организации: <subdomain>.food-flow.ru. Формат тот же, что в CHECK миграции 029
  subdomain: Joi.string().lowercase().min(2).max(63)
    .pattern(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])$/)
    .allow('', null),
  owner: Joi.object({
    email: Joi.string().email().required(),
    password: Joi.string().min(8).max(100).required(),
    firstName: Joi.string().min(1).max(100).required(),
    lastName: Joi.string().max(100).allow('', null),
    phone: Joi.string().max(20).allow('', null)
  }).required()
});

const ENTERPRISE_ROLES = ['owner', 'admin', 'manager', 'operator', 'chef', 'waiter', 'cashier', 'employee', 'viewer'];

const createStaffSchema = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().min(8).max(100).required(),
  firstName: Joi.string().min(1).max(100).required(),
  lastName: Joi.string().max(100).allow('', null),
  phone: Joi.string().max(20).allow('', null),
  role: Joi.string().valid(...ENTERPRISE_ROLES).required()
});

const subdomainRule = Joi.string().lowercase().min(2).max(63)
  .pattern(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])$/)
  .messages({ 'string.pattern.base': 'Поддомен: строчные латинские буквы, цифры и дефис, не по краям' });

const updateEnterpriseSchema = Joi.object({
  connection_server: Joi.string().valid('main','nuhov'),
  name: Joi.string().min(1).max(200),
  legal_name: Joi.string().max(200).allow('', null),
  tax_id: Joi.string().max(50).allow('', null),
  phone: Joi.string().max(20).allow('', null),
  email: Joi.string().email().allow('', null),
  website: Joi.string().max(200).allow('', null),
  logo_url: Joi.string().max(500).allow('', null),
  business_type: Joi.string().valid('restaurant', 'cafe', 'coffee_shop', 'delivery', 'production'),
  subdomain: subdomainRule.allow('', null),
  subscription_plan: Joi.string().max(50),
  currency: Joi.string().max(10),
  timezone: Joi.string().max(60),
  language: Joi.string().max(10)
}).min(1);

const router = Router();
const enterpriseService = new EnterpriseService(config.database.url);
const pool = new Pool({ connectionString: config.database.url });

/**
 * @swagger
 * /api/enterprises:
 *   post:
 *     summary: Create a new enterprise
 *     tags: [Enterprises]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name:
 *                 type: string
 *               legal_name:
 *                 type: string
 *               tax_id:
 *                 type: string
 *               phone:
 *                 type: string
 *               email:
 *                 type: string
 *               website:
 *                 type: string
 *     responses:
 *       201:
 *         description: Enterprise created successfully
 */
router.post('/', authenticateUser, requireSuperAdmin, async (req, res) => {
  try {
    const { error, value } = createEnterpriseSchema.validate(req.body);
    if (error) {
      return res.status(400).json({ error: 'Validation error', message: error.message });
    }
    const { owner, ...enterpriseData } = value;
    const result = await enterpriseService.createEnterpriseWithOwner(enterpriseData, owner);
    // Сертификат на <sub>.food-flow.ru — сразу, чтобы первый же заход был по https
    const certificate = await requestCertificate(result.enterprise.subdomain);
    if (certificate.status === 'failed') console.error('Subdomain certificate failed:', certificate);

    return res.status(201).json({
      success: true,
      enterprise: result.enterprise,
      owner: result.owner,
      certificate
    });
  } catch (error: any) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'Conflict', message: 'Такой поддомен уже занят' });
    }
    const status = error.statusCode || 500;
    if (status >= 500) console.error('Failed to create enterprise:', error);
    return res.status(status).json({
      error: status >= 500 ? 'Failed to create enterprise' : error.message,
      message: error.message
    });
  }
});

/**
 * @swagger
 * /api/enterprises:
 *   get:
 *     summary: List all enterprises (super-admin only)
 *     tags: [Enterprises]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: All enterprises retrieved successfully
 */
router.get('/', authenticateUser, requireSuperAdmin, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 100, 500);
    const offset = parseInt(req.query.offset as string) || 0;
    const result = await enterpriseService.getAllEnterprises(limit, offset);
    return res.json({ success: true, ...result });
  } catch (error: any) {
    console.error('Failed to list enterprises:', error);
    return res.status(500).json({ error: 'Failed to list enterprises', message: error.message });
  }
});

// ═══════════════════ Super-admin management ═══════════════════
/**
 * @swagger
 * /api/enterprises/{id}/staff:
 *   post:
 *     summary: Создать сотрудника предприятия вместе с логином (владелец/админ организации или супер-админ)
 *     tags: [Enterprises]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       201:
 *         description: Сотрудник создан
 */
/**
 * @swagger
 * /api/enterprises/by-host:
 *   get:
 *     summary: Организация по адресу (поддомену). Публичный — нужен экрану входа до авторизации
 *     tags: [Enterprises]
 *     parameters:
 *       - in: query
 *         name: host
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Организация найдена
 *       404:
 *         description: Поддомен не привязан
 */
router.get('/by-host', async (req, res) => {
  try {
    // Хост берём из query (её шлёт фронт) либо из заголовка самого запроса
    const raw = (req.query.host as string) || req.headers['x-forwarded-host'] as string || req.headers.host || '';
    const enterprise = await enterpriseService.getEnterpriseByHost(raw);
    if (!enterprise) {
      return res.status(404).json({ error: 'Not Found', message: 'Поддомен не привязан к организации' });
    }
    // Отдаём только то, что нужно экрану входа — это публичный роут
    return res.json({
      enterprise: {
        id: enterprise.id,
        name: enterprise.name,
        subdomain: enterprise.subdomain,
        business_type: enterprise.business_type,
        logo_url: enterprise.logo_url || null
      }
    });
  } catch (error) {
    console.error('by-host lookup:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/:id/staff', authenticateUser, async (req, res) => {
  try {
    const { error, value } = createStaffSchema.validate(req.body);
    if (error) {
      return res.status(400).json({ error: 'Validation error', message: error.message });
    }

    // Права: супер-админ — сквозной; иначе владелец/админ ИМЕННО этой организации
    // (сравниваем с членством, а не берём :id на веру — иначе владелец одной
    //  организации мог бы завести сотрудника в чужую)
    if (req.userRole !== 'super_admin') {
      const memberships = await enterpriseService.getUserEnterprises(req.userId!);
      const membership = memberships.find((m: any) => m.enterprise_id === req.params.id);
      if (!membership || !['owner', 'admin'].includes(membership.user_role)) {
        return res.status(403).json({
          error: 'Forbidden',
          message: 'Создавать сотрудников может владелец или админ организации'
        });
      }
    }

    const staff = await enterpriseService.createStaffUser(req.params.id, value);
    return res.status(201).json({ success: true, staff });
  } catch (error: any) {
    const status = error.statusCode || 500;
    if (status >= 500) console.error('Failed to create staff user:', error);
    return res.status(status).json({ error: status >= 500 ? 'Не удалось создать сотрудника' : error.message, message: error.message });
  }
});

// ── Кассир режима кассы ──────────────────────────────────────────────────
// Создаёт кассира (role=cashier + PIN), который может заходить в /cash-register.html.

const createCashierSchema = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().min(6).max(128).required(),
  firstName: Joi.string().min(1).max(100).required(),
  lastName: Joi.string().max(100).allow('', null).optional(),
  // PIN кассы — ровно 4 цифры: на планшете его набирают на цифровой клавиатуре
  pin: Joi.string().pattern(/^[0-9]{4}$/).required()
    .messages({ 'string.pattern.base': 'PIN — ровно 4 цифры' }),
});

router.post('/:id/cashiers', authenticateUser, async (req, res) => {
  try {
    const { error, value } = createCashierSchema.validate(req.body);
    if (error) {
      return res.status(400).json({ error: 'Validation error', message: error.message });
    }

    // Права: супер-админ — сквозной; иначе владелец/админ ИМЕННО этой организации
    if (req.userRole !== 'super_admin') {
      const memberships = await enterpriseService.getUserEnterprises(req.userId!);
      const membership = memberships.find((m: any) => m.enterprise_id === req.params.id);
      if (!membership || !['owner', 'admin'].includes(membership.user_role)) {
        return res.status(403).json({
          error: 'Forbidden',
          message: 'Создавать кассира может владелец или админ организации'
        });
      }
    }

    const cashier = await enterpriseService.createCashier(req.params.id, value);
    return res.status(201).json({ success: true, cashier });
  } catch (error: any) {
    const status = error.statusCode || 500;
    if (status >= 500) console.error('Failed to create cashier:', error);
    return res.status(status).json({ error: status >= 500 ? 'Не удалось создать кассира' : error.message, message: error.message });
  }
});

const cashierPinSchema = Joi.object({
  pin: Joi.string().pattern(/^[0-9]{4}$/).required()
    .messages({ 'string.pattern.base': 'PIN — ровно 4 цифры' }),
});

/**
 * Кому вызывающий вправе задать PIN: кассиру — владелец и админ; админу (PIN
 * подтверждения возвратов) — владелец; себе — владелец и админ сами. Без PIN
 * хотя бы одного владельца/админа касса не проведёт ни одного возврата.
 */
export function pinTargetRoles(requesterRole: string | null, isSuperAdmin: boolean, isSelf: boolean): string[] {
  const roles = ['cashier'];
  if (isSuperAdmin || requesterRole === 'owner') roles.push('admin');
  if (isSelf && requesterRole && ['owner', 'admin'].includes(requesterRole)) roles.push(requesterRole);
  return Array.from(new Set(roles));
}

router.put('/:id/cashiers/:userId/pin', authenticateUser, async (req, res) => {
  try {
    const { error, value } = cashierPinSchema.validate(req.body);
    if (error) return res.status(400).json({ error: 'Validation error', message: error.details[0].message });
    const isSuper = req.userRole === 'super_admin';
    let requesterRole: string | null = null;
    if (!isSuper) {
      const memberships = await enterpriseService.getUserEnterprises(req.userId!);
      const membership = memberships.find((m: any) => m.enterprise_id === req.params.id);
      if (!membership || !['owner', 'admin'].includes(membership.user_role)) {
        return res.status(403).json({ error: 'Forbidden', message: 'Задавать PIN может владелец или админ организации' });
      }
      requesterRole = membership.user_role;
    }
    const roles = pinTargetRoles(requesterRole, isSuper, req.params.userId === req.userId);
    const targetRole = await enterpriseService.getMemberRole(req.params.id, req.params.userId);
    if (!targetRole) return res.status(404).json({ error: 'Not found', message: 'Сотрудник не найден в этой организации' });
    if (!roles.includes(targetRole)) {
      const why = targetRole === 'owner'
        ? 'PIN владельца задаёт только сам владелец — «Устройства» → «Мой PIN подтверждения»'
        : targetRole === 'admin'
          ? 'PIN администратора задаёт владелец организации или сам администратор'
          : 'PIN нужен только кассиру и администратору — смените роль сотрудника';
      return res.status(403).json({ error: 'Forbidden', message: why });
    }
    const ok = await enterpriseService.setCashierPin(req.params.id, req.params.userId, value.pin, roles);
    if (!ok) return res.status(404).json({ error: 'Not found', message: 'Сотрудник не найден в этой организации' });
    return res.status(200).json({ success: true, role: targetRole });
  } catch (error: any) {
    if (error.statusCode && error.statusCode < 500) {
      return res.status(error.statusCode).json({ error: error.message, message: error.message });
    }
    console.error('Failed to set cashier PIN:', error);
    return res.status(500).json({ error: 'Не удалось задать PIN', message: 'Не удалось задать PIN' });
  }
});

// ── Пароль сотрудника ───────────────────────────────────────────────────
const staffPasswordSchema = Joi.object({
  password: Joi.string().min(8).max(100).required()
    .messages({ 'string.min': 'Пароль — минимум 8 символов' }),
});

router.put('/:id/staff/:userId/password', authenticateUser, async (req, res) => {
  try {
    const { error, value } = staffPasswordSchema.validate(req.body);
    if (error) return res.status(400).json({ error: 'Validation error', message: error.details[0].message });
    if (Joi.string().uuid().validate(req.params.userId).error) {
      return res.status(400).json({ error: 'Validation error', message: 'Некорректный id сотрудника' });
    }
    if (!(await requireOwnerOrAdmin(req, res, 'Менять пароль сотрудника'))) return;
    const r = await enterpriseService.setStaffPassword(req.params.id, req.params.userId, value.password);
    if (r === 'not_found') return res.status(404).json({ error: 'Not found', message: 'Сотрудник не найден в этой организации' });
    if (r === 'owner') return res.status(403).json({ error: 'Forbidden', message: 'Пароль владельца меняется только в его профиле' });
    return res.status(200).json({ success: true });
  } catch (err: any) {
    console.error('Failed to set staff password:', err);
    return res.status(500).json({ error: 'Не удалось сменить пароль', message: 'Не удалось сменить пароль' });
  }
});

// ── Планшеты кассы ──────────────────────────────────────────────────────
// Владелец привязывает планшет к кассе один раз; дальше кассиры входят на нём
// только PIN-ом (POST /api/auth/cash-register/pin-login).

async function requireOwnerOrAdmin(req: any, res: any, action: string): Promise<boolean> {
  if (req.userRole === 'super_admin') return true;
  const memberships = await enterpriseService.getUserEnterprises(req.userId!);
  const membership = memberships.find((m: any) => m.enterprise_id === req.params.id);
  if (!membership || !['owner', 'admin'].includes(membership.user_role)) {
    res.status(403).json({ error: 'Forbidden', message: action + ' может владелец или админ организации' });
    return false;
  }
  return true;
}

// ── PIN администратора: подтверждает возвраты и правку чеков на кассе ──
const ownPinSchema = Joi.object({
  pin: Joi.string().pattern(/^[0-9]{4}$/).required().messages({ 'string.pattern.base': 'PIN — ровно 4 цифры' }),
});

router.get('/:id/my-approval-pin', authenticateUser, async (req, res) => {
  try {
    if (!(await requireOwnerOrAdmin(req, res, 'PIN подтверждения задаёт'))) return;
    const hasPin = await enterpriseService.hasOwnApprovalPin(req.userId!);
    // Свой PIN показываем только его владельцу — чужие PIN админов не видны никому
    return res.json({ hasPin, pin: hasPin ? await enterpriseService.getOwnApprovalPin(req.userId!) : null });
  } catch (err) {
    console.error('Get own approval pin failed:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/:id/my-approval-pin', authenticateUser, async (req, res) => {
  try {
    const { error, value } = ownPinSchema.validate(req.body);
    if (error) return res.status(400).json({ error: 'Validation error', message: error.details[0].message });
    if (!(await requireOwnerOrAdmin(req, res, 'PIN подтверждения задаёт'))) return;
    const ok = await enterpriseService.setOwnApprovalPin(req.params.id, req.userId!, value.pin);
    if (!ok) return res.status(403).json({ error: 'Forbidden', message: 'PIN подтверждения задаёт владелец или админ организации' });
    return res.json({ success: true });
  } catch (err: any) {
    if (err.statusCode === 409) return res.status(409).json({ error: 'Conflict', message: err.message });
    console.error('Set own approval pin failed:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

const bindDeviceSchema = Joi.object({
  registerId: Joi.string().uuid().required(),
  name: Joi.string().trim().max(100).allow('').optional(),
});

router.post('/:id/cash-devices', authenticateUser, async (req, res) => {
  try {
    const { error, value } = bindDeviceSchema.validate(req.body);
    if (error) return res.status(400).json({ error: 'Validation error', message: error.details[0].message });
    if (!(await requireOwnerOrAdmin(req, res, 'Привязать планшет'))) return;
    const r = await enterpriseService.bindCashDevice(req.params.id, value.registerId, req.userId!, value.name);
    return res.status(201).json({ success: true, ...r });
  } catch (error: any) {
    if (error.statusCode && error.statusCode < 500) return res.status(error.statusCode).json({ error: error.message, message: error.message });
    console.error('Failed to bind cash device:', error);
    return res.status(500).json({ error: 'Не удалось привязать планшет', message: 'Не удалось привязать планшет' });
  }
});

router.get('/:id/cash-devices', authenticateUser, async (req, res) => {
  try {
    if (!(await requireOwnerOrAdmin(req, res, 'Смотреть планшеты'))) return;
    return res.status(200).json({ success: true, devices: await enterpriseService.listCashDevices(req.params.id) });
  } catch (error: any) {
    console.error('Failed to list cash devices:', error);
    return res.status(500).json({ error: 'Не удалось получить планшеты', message: 'Не удалось получить планшеты' });
  }
});

router.delete('/:id/cash-devices/:deviceId', authenticateUser, async (req, res) => {
  try {
    if (!(await requireOwnerOrAdmin(req, res, 'Отвязать планшет'))) return;
    const ok = await enterpriseService.revokeCashDevice(req.params.id, req.params.deviceId);
    if (!ok) return res.status(404).json({ error: 'Not found', message: 'Планшет не найден' });
    return res.status(200).json({ success: true });
  } catch (error: any) {
    console.error('Failed to revoke cash device:', error);
    return res.status(500).json({ error: 'Не удалось отвязать планшет', message: 'Не удалось отвязать планшет' });
  }
});

router.get('/:id/cashiers', authenticateUser, async (req, res) => {
  try {
    if (req.userRole !== 'super_admin') {
      const memberships = await enterpriseService.getUserEnterprises(req.userId!);
      const membership = memberships.find((m: any) => m.enterprise_id === req.params.id);
      if (!membership || !['owner', 'admin'].includes(membership.user_role)) {
        return res.status(403).json({ error: 'Forbidden', message: 'Смотреть кассиров может владелец или админ организации' });
      }
    }
    const cashiers = await enterpriseService.listCashiers(req.params.id);
    return res.status(200).json({ success: true, cashiers });
  } catch (error: any) {
    const status = error.statusCode || 500;
    if (status >= 500) console.error('Failed to list cashiers:', error);
    return res.status(status).json({ error: status >= 500 ? 'Не удалось получить кассиров' : error.message, message: error.message });
  }
});

// Все ниже — только super_admin (requireSuperAdmin), без enterpriseContext.

function genPassword(): string {
  return crypto.randomBytes(9).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) + '1a';
}

// Этап 1: сброс пароля владельцу организации
router.post('/:id/reset-owner-password', authenticateUser, requireSuperAdmin, async (req, res) => {
  try {
    const owner = await enterpriseService.getEnterpriseOwner(req.params.id);
    if (!owner) return res.status(404).json({ error: 'У организации нет владельца' });
    const provided = (req.body?.newPassword || '').trim();
    if (provided && provided.length < 8) return res.status(400).json({ error: 'Пароль минимум 8 символов' });
    const newPassword = provided || genPassword();
    await enterpriseService.resetMemberPassword(req.params.id, owner.userId, newPassword);
    return res.json({ success: true, ownerEmail: owner.email, newPassword });
  } catch (error: any) {
    console.error('reset-owner-password:', error);
    return res.status(500).json({ error: 'Не удалось сбросить пароль' });
  }
});

router.get('/:id/connection-status', authenticateUser, requireSuperAdmin, async (req,res) => {
  try {
    const org = await enterpriseService.getEnterpriseById(req.params.id);
    if (!org) return res.status(404).json({error:'Организация не найдена'});
    return res.set('Cache-Control','no-store').json({ ...await checkEntry(org), state: org.entry_state });
  } catch { return res.status(503).json({error:'Проверка недоступна'}); }
});

// Этап 2: редактирование организации супер-админом
router.patch('/:id', authenticateUser, requireSuperAdmin, async (req, res) => {
  try {
    const { error: vErr, value } = updateEnterpriseSchema.validate(req.body, { stripUnknown: true });
    if (vErr) {
      return res.status(400).json({ error: 'Validation error', message: vErr.details[0].message });
    }
    if (value.connection_server === 'nuhov' && 'subdomain' in value && !value.subdomain) {
      return res.status(400).json({error:'Для Nuhov нужен поддомен'});
    }
    const enterprise = await enterpriseService.updateEnterprise(req.params.id, value, true);
    const certificate = value.subdomain ? await requestCertificate(enterprise.subdomain) : undefined;
    return res.json({ success: true, enterprise, certificate });
  } catch (error: any) {
    if (error.message === 'Enterprise not found') return res.status(404).json({ error: error.message });
    if (error.statusCode === 400) return res.status(400).json({ error: 'Validation error', message: error.message });
    // 23505 — уникальный индекс по subdomain: адрес уже занят другой организацией
    if (error.code === '23505') {
      return res.status(409).json({ error: 'Conflict', message: 'Такой поддомен уже занят' });
    }
    if (error.constraint === 'entry_rename') return res.status(400).json({error: error.message});
    // 23514 — CHECK на формат поддомена (страховка, если запрос прошёл мимо схемы)
    if (error.code === '23514') {
      return res.status(400).json({ error: 'Validation error', message: 'Недопустимый формат поддомена' });
    }
    console.error('super-admin patch enterprise:', error);
    return res.status(500).json({ error: 'Не удалось обновить организацию' });
  }
});

// Этап 3: пользователи организации + сброс пароля любому + деактивация
router.get('/:id/members', authenticateUser, requireSuperAdmin, async (req, res) => {
  try {
    const members = await enterpriseService.listEnterpriseMembers(req.params.id);
    return res.json({ success: true, members });
  } catch (error: any) {
    console.error('list members:', error);
    return res.status(500).json({ error: 'Не удалось получить пользователей' });
  }
});

router.post('/:id/members/:userId/reset-password', authenticateUser, requireSuperAdmin, async (req, res) => {
  try {
    const provided = (req.body?.newPassword || '').trim();
    if (provided && provided.length < 8) return res.status(400).json({ error: 'Пароль минимум 8 символов' });
    const newPassword = provided || genPassword();
    const ok = await enterpriseService.resetMemberPassword(req.params.id, req.params.userId, newPassword);
    if (!ok) return res.status(404).json({ error: 'Пользователь не найден в этой организации' });
    return res.json({ success: true, newPassword });
  } catch (error: any) {
    console.error('reset member password:', error);
    return res.status(500).json({ error: 'Не удалось сбросить пароль' });
  }
});

router.patch('/:id/members/:userId', authenticateUser, requireSuperAdmin, async (req, res) => {
  try {
    if (typeof req.body?.isActive !== 'boolean') return res.status(400).json({ error: 'isActive (boolean) обязателен' });
    const ok = await enterpriseService.setMemberActive(req.params.id, req.params.userId, req.body.isActive);
    if (!ok) return res.status(404).json({ error: 'Пользователь не найден в этой организации' });
    return res.json({ success: true });
  } catch (error: any) {
    console.error('set member active:', error);
    return res.status(500).json({ error: 'Не удалось обновить пользователя' });
  }
});

// Этап 4: «Войти в организацию» — impersonation-токен (супер-админ действует
// как владелец: role=restaurant_owner + enterpriseId → работает tenant-scope)
router.post('/:id/impersonate', authenticateUser, requireSuperAdmin, async (req, res) => {
  try {
    const enterprise = await enterpriseService.getEnterpriseById(req.params.id);
    if (!enterprise) return res.status(404).json({ error: 'Организация не найдена' });
    const owner = await enterpriseService.getEnterpriseOwner(req.params.id);
    const impUserId = owner ? owner.userId : req.userId!;
    const impEmail = owner ? owner.email : 'superadmin';
    const accessToken = jwt.sign(
      {
        userId: impUserId,
        email: impEmail,
        role: 'restaurant_owner',
        enterpriseId: req.params.id,
        enterpriseRole: 'owner',
        impersonatedBy: req.userId
      },
      config.jwt.secret,
      { expiresIn: config.jwt.accessExpiresIn } as jwt.SignOptions
    );
    return res.json({
      success: true,
      accessToken,
      user: {
        userId: impUserId, email: impEmail, role: 'restaurant_owner',
        enterpriseId: req.params.id, enterpriseRole: 'owner',
        first_name: enterprise.name, enterpriseName: enterprise.name
      },
      enterprise
    });
  } catch (error: any) {
    console.error('impersonate:', error);
    return res.status(500).json({ error: 'Не удалось войти в организацию' });
  }
});

/**
 * @swagger
 * /api/enterprises/my:
 *   get:
 *     summary: Get current user's enterprises
 *     tags: [Enterprises]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: User enterprises retrieved successfully
 */
router.get('/my', authenticateUser, async (req, res) => {
  try {
    const enterprises = await enterpriseService.getUserEnterprises(req.userId!);

    return res.json({
      success: true,
      enterprises
    });
  } catch (error: any) {
    console.error('Failed to get user enterprises:', error);
    return res.status(500).json({
      error: 'Failed to get enterprises',
      message: error.message
    });
  }
});

/**
 * @swagger
 * /api/enterprises/{id}:
 *   get:
 *     summary: Get enterprise by ID
 *     tags: [Enterprises]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Enterprise retrieved successfully
 */
router.get(
  '/:id',
  authenticateUser,
  enterpriseContext(enterpriseService),
  async (req, res) => {
    try {
      const { id } = req.params;

      // Verify user has access
      const hasAccess = await enterpriseService.checkUserAccess(
        req.userId!,
        id
      );

      if (!hasAccess) {
        return res.status(403).json({
          error: 'Access denied',
          message: 'You do not have access to this enterprise'
        });
      }

      const enterprise = await enterpriseService.getEnterpriseById(id);

      if (!enterprise) {
        return res.status(404).json({
          error: 'Enterprise not found'
        });
      }

      return res.json({
        success: true,
        enterprise
      });
    } catch (error: any) {
      console.error('Failed to get enterprise:', error);
      return res.status(500).json({
        error: 'Failed to get enterprise',
        message: error.message
      });
    }
  }
);

/**
 * @swagger
 * /api/enterprises/{id}:
 *   put:
 *     summary: Update enterprise
 *     tags: [Enterprises]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *     responses:
 *       200:
 *         description: Enterprise updated successfully
 */
router.put(
  '/:id',
  authenticateUser,
  enterpriseContext(enterpriseService),
  requireEnterpriseRole('owner', 'admin'),
  async (req, res) => {
    try {
      const { id } = req.params;

      if (req.body?.connection_server !== undefined) return res.status(403).json({error:'Только супер-администратор'});
      const enterprise = await enterpriseService.updateEnterprise(id, req.body);
      const certificate = req.body && req.body.subdomain
        ? await requestCertificate(enterprise.subdomain) : undefined;

      return res.json({
        success: true,
        enterprise,
        certificate
      });
    } catch (error: any) {
      console.error('Failed to update enterprise:', error);
      return res.status(500).json({
        error: 'Failed to update enterprise',
        message: error.message
      });
    }
  }
);

/**
 * @swagger
 * /api/enterprises/{id}:
 *   delete:
 *     summary: Delete enterprise (soft delete)
 *     tags: [Enterprises]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Enterprise deleted successfully
 */
router.delete(
  '/:id',
  authenticateUser,
  enterpriseContext(enterpriseService),
  requireEnterpriseRole('owner'),
  async (req, res) => {
    try {
      const { id } = req.params;

      await enterpriseService.deleteEnterprise(id);

      return res.json({
        success: true,
        message: 'Enterprise deleted successfully'
      });
    } catch (error: any) {
      console.error('Failed to delete enterprise:', error);
      return res.status(500).json({
        error: 'Failed to delete enterprise',
        message: error.message
      });
    }
  }
);

/**
 * @swagger
 * /api/enterprises/{id}/users:
 *   get:
 *     summary: Get enterprise users
 *     tags: [Enterprises]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Enterprise users retrieved successfully
 */
router.get(
  '/:id/users',
  authenticateUser,
  enterpriseContext(enterpriseService),
  async (req, res) => {
    try {
      const { id } = req.params;

      const users = await enterpriseService.getEnterpriseUsers(id);

      return res.json({
        success: true,
        users
      });
    } catch (error: any) {
      console.error('Failed to get enterprise users:', error);
      return res.status(500).json({
        error: 'Failed to get enterprise users',
        message: error.message
      });
    }
  }
);

/**
 * @swagger
 * /api/enterprises/{id}/users:
 *   post:
 *     summary: Add user to enterprise
 *     tags: [Enterprises]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userId, role]
 *             properties:
 *               userId:
 *                 type: string
 *                 format: uuid
 *               role:
 *                 type: string
 *                 enum: [owner, admin, manager, employee, viewer]
 *               permissions:
 *                 type: object
 *     responses:
 *       201:
 *         description: User added to enterprise successfully
 */
router.post(
  '/:id/users',
  authenticateUser,
  enterpriseContext(enterpriseService),
  requireEnterpriseRole('owner', 'admin'),
  async (req, res) => {
    try {
      const { id } = req.params;
      const { userId, role, permissions } = req.body;

      if (!userId || !role) {
        return res.status(400).json({
          error: 'Missing required fields',
          message: 'userId and role are required'
        });
      }

      const enterpriseUser = await enterpriseService.addUserToEnterprise(
        id,
        userId,
        role,
        permissions
      );

      return res.status(201).json({
        success: true,
        enterpriseUser
      });
    } catch (error: any) {
      console.error('Failed to add user to enterprise:', error);
      return res.status(500).json({
        error: 'Failed to add user to enterprise',
        message: error.message
      });
    }
  }
);

/**
 * @swagger
 * /api/enterprises/{id}/users/{userId}:
 *   put:
 *     summary: Update user role in enterprise
 *     tags: [Enterprises]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [role]
 *             properties:
 *               role:
 *                 type: string
 *               permissions:
 *                 type: object
 *     responses:
 *       200:
 *         description: User role updated successfully
 */
router.put(
  '/:id/users/:userId',
  authenticateUser,
  enterpriseContext(enterpriseService),
  requireEnterpriseRole('owner', 'admin'),
  async (req, res) => {
    try {
      const { id, userId } = req.params;
      const { role, permissions } = req.body;

      if (!role) {
        return res.status(400).json({
          error: 'Missing required field: role'
        });
      }

      const enterpriseUser = await enterpriseService.updateUserRole(
        id,
        userId,
        role,
        permissions
      );

      return res.json({
        success: true,
        enterpriseUser
      });
    } catch (error: any) {
      console.error('Failed to update user role:', error);
      return res.status(500).json({
        error: 'Failed to update user role',
        message: error.message
      });
    }
  }
);

/**
 * @swagger
 * /api/enterprises/{id}/users/{userId}:
 *   delete:
 *     summary: Remove user from enterprise
 *     tags: [Enterprises]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: User removed from enterprise successfully
 */
router.delete(
  '/:id/users/:userId',
  authenticateUser,
  enterpriseContext(enterpriseService),
  requireEnterpriseRole('owner', 'admin'),
  async (req, res) => {
    try {
      const { id, userId } = req.params;

      await enterpriseService.removeUserFromEnterprise(id, userId);

      return res.json({
        success: true,
        message: 'User removed from enterprise successfully'
      });
    } catch (error: any) {
      console.error('Failed to remove user from enterprise:', error);
      return res.status(500).json({
        error: 'Failed to remove user from enterprise',
        message: error.message
      });
    }
  }
);

/**
 * @swagger
 * /api/enterprises/{id}/stats:
 *   get:
 *     summary: Get enterprise statistics
 *     tags: [Enterprises]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Enterprise statistics retrieved successfully
 */
router.get(
  '/:id/stats',
  authenticateUser,
  enterpriseContext(enterpriseService),
  async (req, res) => {
    try {
      const { id } = req.params;

      const stats = await enterpriseService.getEnterpriseStats(id);

      return res.json({
        success: true,
        stats
      });
    } catch (error: any) {
      console.error('Failed to get enterprise stats:', error);
      return res.status(500).json({
        error: 'Failed to get enterprise stats',
        message: error.message
      });
    }
  }
);

// ============================================================
// Chain Management (Phase 9)
// ============================================================

/**
 * GET /api/enterprises/:id/restaurants
 * List all restaurants in the enterprise chain
 */
router.get(
  '/:id/restaurants',
  authenticateUser,
  enterpriseContext(enterpriseService),
  async (req, res) => {
    try {
      const { id } = req.params;
      const result = await pool.query(
        `SELECT r.*, ra.street_address, ra.city,
                (SELECT COUNT(*) FROM orders o WHERE o.restaurant_id = r.id AND o.status = 'completed') as total_orders,
                (SELECT COALESCE(SUM(total), 0) FROM orders o WHERE o.restaurant_id = r.id AND o.status = 'completed') as total_revenue
         FROM restaurants r
         LEFT JOIN restaurant_addresses ra ON ra.restaurant_id = r.id
         WHERE r.enterprise_id = $1 AND r.is_active = true
         ORDER BY r.name`,
        [id]
      );
      return res.json({ success: true, restaurants: result.rows });
    } catch (error: any) {
      console.error('Failed to get chain restaurants:', error);
      return res.status(500).json({ error: 'Failed to get restaurants' });
    }
  }
);

/**
 * GET /api/enterprises/:id/analytics
 * Cross-restaurant analytics for the chain
 */
router.get(
  '/:id/analytics',
  authenticateUser,
  enterpriseContext(enterpriseService),
  async (req, res) => {
    try {
      const { id } = req.params;
      const dateFrom = req.query.dateFrom as string || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const dateTo = req.query.dateTo as string || new Date().toISOString();

      // Summary across all restaurants
      const summary = await pool.query(
        `SELECT
          COUNT(*) as total_orders,
          COALESCE(SUM(total), 0) as total_revenue,
          COALESCE(AVG(total), 0) as average_check,
          COUNT(DISTINCT customer_id) as unique_customers
         FROM orders
         WHERE enterprise_id = $1 AND created_at >= $2 AND created_at <= $3 AND status = 'completed'`,
        [id, dateFrom, dateTo]
      );

      // Per-restaurant breakdown
      const perRestaurant = await pool.query(
        `SELECT r.id, r.name,
          COUNT(o.id) as order_count,
          COALESCE(SUM(o.total), 0) as revenue,
          COALESCE(AVG(o.total), 0) as avg_check
         FROM restaurants r
         LEFT JOIN orders o ON o.restaurant_id = r.id AND o.created_at >= $2 AND o.created_at <= $3 AND o.status = 'completed'
         WHERE r.enterprise_id = $1 AND r.is_active = true
         GROUP BY r.id, r.name
         ORDER BY revenue DESC`,
        [id, dateFrom, dateTo]
      );

      // Daily trend
      const daily = await pool.query(
        `SELECT DATE(created_at) as date,
          COUNT(*) as orders,
          COALESCE(SUM(total), 0) as revenue
         FROM orders
         WHERE enterprise_id = $1 AND created_at >= $2 AND created_at <= $3 AND status = 'completed'
         GROUP BY DATE(created_at)
         ORDER BY date ASC`,
        [id, dateFrom, dateTo]
      );

      return res.json({
        success: true,
        summary: summary.rows[0],
        perRestaurant: perRestaurant.rows,
        daily: daily.rows
      });
    } catch (error: any) {
      console.error('Failed to get chain analytics:', error);
      return res.status(500).json({ error: 'Failed to get analytics' });
    }
  }
);

/**
 * Menu Templates CRUD
 */
router.get(
  '/:id/menu-templates',
  authenticateUser,
  enterpriseContext(enterpriseService),
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT * FROM enterprise_menu_templates WHERE enterprise_id = $1 AND is_active = true ORDER BY name`,
        [req.params.id]
      );
      return res.json({ success: true, templates: result.rows });
    } catch (error: any) {
      return res.status(500).json({ error: 'Failed to get templates' });
    }
  }
);

router.post(
  '/:id/menu-templates',
  authenticateUser,
  enterpriseContext(enterpriseService),
  requireEnterpriseRole('owner', 'admin', 'manager'),
  async (req, res) => {
    try {
      const { name, description, templateData } = req.body;
      if (!name) return res.status(400).json({ error: 'name is required' });

      const result = await pool.query(
        `INSERT INTO enterprise_menu_templates (enterprise_id, name, description, template_data)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [req.params.id, name, description || null, JSON.stringify(templateData || {})]
      );
      return res.status(201).json({ success: true, template: result.rows[0] });
    } catch (error: any) {
      return res.status(500).json({ error: 'Failed to create template' });
    }
  }
);

router.put(
  '/:id/menu-templates/:templateId',
  authenticateUser,
  enterpriseContext(enterpriseService),
  requireEnterpriseRole('owner', 'admin', 'manager'),
  async (req, res) => {
    try {
      const fields: string[] = [];
      const values: any[] = [];
      let p = 1;

      if (req.body.name !== undefined) { fields.push(`name = $${p++}`); values.push(req.body.name); }
      if (req.body.description !== undefined) { fields.push(`description = $${p++}`); values.push(req.body.description); }
      if (req.body.templateData !== undefined) { fields.push(`template_data = $${p++}`); values.push(JSON.stringify(req.body.templateData)); }
      if (req.body.isActive !== undefined) { fields.push(`is_active = $${p++}`); values.push(req.body.isActive); }

      if (!fields.length) return res.status(400).json({ error: 'No fields to update' });

      values.push(req.params.templateId);
      const templateParam = p++;
      values.push(req.enterpriseId);
      // Tenant guard: шаблон должен принадлежать предприятию из контекста,
      // иначе по чужому templateId можно обновить шаблон другого предприятия
      const result = await pool.query(
        `UPDATE enterprise_menu_templates SET ${fields.join(', ')}
         WHERE id = $${templateParam} AND enterprise_id = $${p} RETURNING *`,
        values
      );
      if (!result.rows[0]) return res.status(404).json({ error: 'Template not found' });
      return res.json({ success: true, template: result.rows[0] });
    } catch (error: any) {
      return res.status(500).json({ error: 'Failed to update template' });
    }
  }
);

/**
 * Restaurant benchmarks
 */
router.get(
  '/:id/benchmarks',
  authenticateUser,
  enterpriseContext(enterpriseService),
  async (req, res) => {
    try {
      const dateFrom = req.query.dateFrom as string;
      const dateTo = req.query.dateTo as string;

      let query = `SELECT rb.*, r.name as restaurant_name
         FROM restaurant_benchmarks rb
         INNER JOIN restaurants r ON rb.restaurant_id = r.id
         WHERE rb.enterprise_id = $1`;
      const values: any[] = [req.params.id];
      let p = 2;

      if (dateFrom) { query += ` AND rb.period_date >= $${p++}`; values.push(dateFrom); }
      if (dateTo) { query += ` AND rb.period_date <= $${p++}`; values.push(dateTo); }

      query += ' ORDER BY rb.period_date DESC, r.name';

      const result = await pool.query(query, values);
      return res.json({ success: true, benchmarks: result.rows });
    } catch (error: any) {
      return res.status(500).json({ error: 'Failed to get benchmarks' });
    }
  }
);

// ===== Интеграция с ВАТС =====
// Настройки правит владелец/админ своего предприятия: реквизиты клиент берёт
// в карточке ВАТС-портала и вводит сам.

router.get('/:id/vats-settings', authenticateUser, async (req: any, res) => {
  try {
    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && req.enterpriseId !== req.params.id) {
      return res.status(403).json({ error: 'Forbidden', message: 'Чужое предприятие' });
    }
    const r = await pool.query(
      `SELECT vats_enabled, vats_host, vats_password, vats_client_type,
              vats_protocol_version, vats_last_connected_at, vats_last_error
         FROM enterprises WHERE id = $1`,
      [req.params.id]
    );
    if (r.rowCount === 0) return res.status(404).json({ error: 'Предприятие не найдено' });
    const row = r.rows[0];
    // Поля перечислены явно: `...row` протащил бы наружу и сам шифротекст
    // пароля, и любое поле, добавленное в таблицу позже.
    return res.json({
      vats_enabled: row.vats_enabled,
      vats_host: row.vats_host,
      vats_client_type: row.vats_client_type,
      vats_protocol_version: row.vats_protocol_version,
      vats_last_connected_at: row.vats_last_connected_at,
      vats_last_error: row.vats_last_error,
      vats_password: maskSecret(row.vats_password),
      vats_password_set: !!row.vats_password
    });
  } catch (e: any) {
    console.error('vats-settings get:', e);
    return res.status(500).json({ error: 'Не удалось получить настройки ВАТС' });
  }
});

router.put('/:id/vats-settings', authenticateUser, async (req: any, res) => {
  try {
    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && req.enterpriseId !== req.params.id) {
      return res.status(403).json({ error: 'Forbidden', message: 'Чужое предприятие' });
    }
    const { error: vErr, value } = vatsSettingsSchema.validate(req.body, { stripUnknown: true });
    if (vErr) {
      return res.status(400).json({ error: 'Validation error', message: vErr.details[0].message });
    }

    // Пустой пароль = «оставить прежний». Это не каприз UI: форма открывается
    // с маской, и без такой трактовки сохранение настроек без повторного
    // ввода пароля затирало бы рабочее подключение.
    const keepPassword = !value.vats_password;
    const encrypted = keepPassword ? null : encryptSecret(value.vats_password);

    const r = await pool.query(
      `UPDATE enterprises
          SET vats_enabled = $1,
              vats_host = NULLIF($2, ''),
              vats_password = CASE WHEN $3::boolean THEN vats_password ELSE $4 END,
              vats_client_type = $5,
              vats_protocol_version = $6,
              updated_at = NOW()
        WHERE id = $7
        RETURNING vats_enabled, vats_host, vats_client_type, vats_protocol_version`,
      [value.vats_enabled, value.vats_host || '', keepPassword, encrypted,
       value.vats_client_type, value.vats_protocol_version, req.params.id]
    );
    if (r.rowCount === 0) return res.status(404).json({ error: 'Предприятие не найдено' });
    // Перечисляем поля явно, а не отдаём строку базы целиком: иначе любое
    // новое поле (в т.ч. vats_password) автоматически уедет клиенту.
    const s = r.rows[0];
    return res.json({
      success: true,
      settings: {
        vats_enabled: s.vats_enabled,
        vats_host: s.vats_host,
        vats_client_type: s.vats_client_type,
        vats_protocol_version: s.vats_protocol_version
      }
    });
  } catch (e: any) {
    // CHECK из миграции 039: включение без адреса или пароля.
    if (e.code === '23514' && String(e.constraint).includes('vats_enabled_needs_creds')) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Чтобы включить интеграцию, укажите адрес и пароль из ВАТС-портала'
      });
    }
    if (String(e.message).includes('ENCRYPTION_KEY')) {
      return res.status(503).json({
        error: 'Service misconfigured',
        message: 'На сервере не настроен ключ шифрования — пароль сохранить нельзя'
      });
    }
    console.error('vats-settings put:', e);
    return res.status(500).json({ error: 'Не удалось сохранить настройки ВАТС' });
  }
});

export default router;
