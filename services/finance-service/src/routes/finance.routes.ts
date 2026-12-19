import { Router, Request, Response } from 'express';
import Joi from 'joi';
import { FinanceService } from '../services/finance.service';
import { ExportService } from '../services/export.service';
import { authenticateUser, authenticateInternal, requireRole } from '../middleware/auth.middleware';
import { idempotencyCheck } from '../middleware/idempotency.middleware';
import { config } from '../config';

const router = Router();
export const financeService = new FinanceService(config.database.url);
const exportService = new ExportService(config.database.url);

// ========== КАССЫ ==========

router.get('/registers', authenticateUser, requireRole('admin', 'owner', 'manager', 'operator', 'waiter', 'cashier'), async (req: Request, res: Response) => {
  try {
    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });
    const registers = await financeService.listRegisters({
      enterpriseId: isSuper ? undefined : req.enterpriseId,
      restaurantId: req.query.restaurantId as string,
      status: req.query.status as string
    });
    return res.json({ registers });
  } catch (error) { console.error('List registers error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

// Касса заводится владельцем/управляющим; кассир только открывает и закрывает смену
router.post('/registers', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const schema = Joi.object({
      restaurantId: Joi.string().uuid().required(),
      name: Joi.string().trim().min(1).max(255).required()
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message, message: error.details[0].message });
    if (!req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });
    const register = await financeService.createRegister({ ...value, enterpriseId: req.enterpriseId });
    return res.status(201).json({ register });
  } catch (error: any) {
    if (error.message === 'Restaurant not found') return res.status(404).json({ error: error.message, message: 'Точка не найдена в вашей организации' });
    console.error('Create register error:', error); return res.status(500).json({ error: 'Internal server error' });
  }
});

// Кассир открывает смену сам с планшета в режиме кассы — иначе наличные не принять,
// пока не придёт управляющий
router.post('/registers/:id/open', authenticateUser, requireRole('admin', 'owner', 'manager', 'cashier'), async (req: Request, res: Response) => {
  try {
    const schema = Joi.object({
      restaurantId: Joi.string().uuid().required(),
      openingBalance: Joi.number().min(0).required()
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });

    const register = await financeService.openRegister(req.params.id, value.restaurantId, req.userId!, value.openingBalance, isSuper ? undefined : req.enterpriseId);
    if (!register) return res.status(404).json({ error: 'Register not found or already open' });
    return res.json({ register });
  } catch (error: any) {
    if (error.message === 'Register already open for this restaurant') return res.status(400).json({ error: error.message });
    console.error('Open register error:', error); return res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/registers/:id/close', authenticateUser, requireRole('admin', 'owner', 'manager', 'cashier'), async (req: Request, res: Response) => {
  try {
    const schema = Joi.object({
      actualBalance: Joi.number().min(0).optional()
    });
    const { error, value } = schema.validate(req.body || {});
    if (error) return res.status(400).json({ error: error.details[0].message });

    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });

    const register = await financeService.closeRegister(req.params.id, req.userId!, value.actualBalance, isSuper ? undefined : req.enterpriseId);
    return res.json({ register });
  } catch (error: any) {
    if (error.message === 'Register not found or already closed') return res.status(404).json({ error: error.message });
    console.error('Close register error:', error); return res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/registers/:id/operations', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });
    const operations = await financeService.getCashOperations(req.params.id, isSuper ? undefined : req.enterpriseId);
    return res.json({ operations });
  } catch (error) { console.error('Get operations error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

router.post('/registers/:id/operations', authenticateUser, requireRole('admin', 'owner', 'manager', 'operator', 'waiter', 'cashier'), async (req: Request, res: Response) => {
  try {
    const schema = Joi.object({
      operationType: Joi.string().valid('sale', 'refund', 'cash_in', 'cash_out', 'encashment').required(),
      amount: Joi.number().positive().required(),
      paymentMethod: Joi.string().max(50).required(),
      orderId: Joi.string().uuid().optional(),
      description: Joi.string().optional()
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });

    const operation = await financeService.addCashOperation({
      registerId: req.params.id,
      enterpriseId: isSuper ? undefined : req.enterpriseId,
      operationType: value.operationType,
      amount: value.amount,
      paymentMethod: value.paymentMethod,
      orderId: value.orderId,
      performedBy: req.userId!,
      description: value.description
    });
    return res.status(201).json({ operation });
  } catch (error) { console.error('Add operation error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

// ========== ПЛАТЕЖИ ==========

router.get('/payments', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });
    const payments = await financeService.getPayments({
      enterpriseId: isSuper ? undefined : req.enterpriseId,
      orderId: req.query.orderId as string,
      status: req.query.status as string,
      paymentMethod: req.query.paymentMethod as string,
      dateFrom: req.query.dateFrom as string,
      dateTo: req.query.dateTo as string
    });
    return res.json({ payments });
  } catch (error) { console.error('Get payments error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

router.post('/payments', authenticateUser, requireRole('admin', 'owner', 'manager', 'operator', 'waiter', 'cashier'), idempotencyCheck, async (req: Request, res: Response) => {
  try {
    const schema = Joi.object({
      orderId: Joi.string().uuid().required(),
      amount: Joi.number().positive().required(),
      paymentMethod: Joi.string().max(50).required(),
      paymentGateway: Joi.string().max(100).optional(),
      externalId: Joi.string().max(255).optional(),
      // Касса пробивает уже полученные деньги — платёж создаётся сразу завершённым.
      // Онлайн-оплаты остаются pending до вебхука шлюза.
      status: Joi.string().valid('pending', 'completed').optional(),
      metadata: Joi.object().optional()
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const payment = await financeService.createPayment({ ...value, enterpriseId: req.enterpriseId });
    return res.status(201).json({ payment });
  } catch (error) { console.error('Create payment error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

router.put('/payments/:id/status', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const schema = Joi.object({
      status: Joi.string().valid('pending', 'completed', 'failed', 'refunded').required(),
      refundAmount: Joi.number().min(0).optional()
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });

    const payment = await financeService.updatePaymentStatus(req.params.id, value.status, value.refundAmount, isSuper ? undefined : req.enterpriseId);
    if (!payment) return res.status(404).json({ error: 'Payment not found' });
    return res.json({ payment });
  } catch (error) { console.error('Update payment status error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

// ========== КАТЕГОРИИ РАСХОДОВ ==========

router.get('/expense-categories', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    if (!req.enterpriseId) return res.status(400).json({ error: 'enterpriseId is required' });
    const categories = await financeService.listExpenseCategories(req.enterpriseId);
    return res.json({ categories });
  } catch (error) { console.error('List expense categories error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

router.post('/expense-categories', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const schema = Joi.object({
      name: Joi.string().max(255).required(),
      parentId: Joi.string().uuid().optional()
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message });
    if (!req.enterpriseId) return res.status(400).json({ error: 'enterpriseId is required' });

    const category = await financeService.createExpenseCategory({ ...value, enterpriseId: req.enterpriseId });
    return res.status(201).json({ category });
  } catch (error) { console.error('Create expense category error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

// ========== РАСХОДЫ ==========

router.get('/expenses', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });
    const expenses = await financeService.listExpenses({
      enterpriseId: isSuper ? undefined : req.enterpriseId,
      restaurantId: req.query.restaurantId as string,
      categoryId: req.query.categoryId as string,
      dateFrom: req.query.dateFrom as string,
      dateTo: req.query.dateTo as string
    });
    return res.json({ expenses });
  } catch (error) { console.error('List expenses error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

router.post('/expenses', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const schema = Joi.object({
      restaurantId: Joi.string().uuid().optional(),
      categoryId: Joi.string().uuid().required(),
      amount: Joi.number().positive().required(),
      description: Joi.string().optional(),
      expenseDate: Joi.string().required(),
      receiptUrl: Joi.string().uri().optional()
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message });
    if (!req.enterpriseId) return res.status(400).json({ error: 'enterpriseId is required' });

    const expense = await financeService.createExpense({
      ...value, enterpriseId: req.enterpriseId, recordedBy: req.userId!
    });
    return res.status(201).json({ expense });
  } catch (error) { console.error('Create expense error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

// Внутренний вызов из inventory-service: расход по подтверждённой накладной поставщика.
// Аутентификация: X-Internal-Token (межсервисный) либо обычный JWT.
router.post('/expenses/from-supply-invoice', authenticateInternal, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const schema = Joi.object({
      supplyInvoiceId: Joi.string().uuid().required(),
      supplierId: Joi.string().uuid().required(),
      amount: Joi.number().positive().required(),
      invoiceNumber: Joi.string().max(255).optional().allow(null, ''),
      enterpriseId: Joi.string().uuid().optional().allow(null),
      performedBy: Joi.string().uuid().optional().allow(null)
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message });

    // При JWT-запросе enterpriseId и performedBy берём из токена (нельзя подменить телом запроса)
    const enterpriseId = req.isInternal ? value.enterpriseId : req.enterpriseId;
    const performedBy = req.isInternal ? value.performedBy : req.userId;

    const { expense, created } = await financeService.createExpenseFromSupplyInvoice({
      supplyInvoiceId: value.supplyInvoiceId,
      supplierId: value.supplierId,
      amount: value.amount,
      invoiceNumber: value.invoiceNumber || undefined,
      enterpriseId,
      performedBy
    });
    return res.status(created ? 201 : 200).json({ expense, created });
  } catch (error) { console.error('Create expense from supply invoice error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

// ========== ОТЧЁТЫ ==========

const reportDay = Joi.string().pattern(/^(?!0000)\d{4}-\d{2}-\d{2}$/).required().custom((day, helpers) => {
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day
    ? day : helpers.error('any.invalid');
});
const overviewQuery = Joi.object({ from: reportDay, to: reportDay, restaurantId: Joi.string().uuid() });

router.get('/reports/sales-overview', authenticateUser, requireRole('admin', 'owner', 'manager'),
  async (req: Request, res: Response) => {
    const actor = Joi.object({ userId: Joi.string().uuid().required(), enterpriseId: Joi.string().uuid().required() })
      .validate({ userId: req.userId, enterpriseId: req.enterpriseId });
    if (actor.error) return res.status(403).json({ error: 'Требуется контекст предприятия' });
    const { value, error } = overviewQuery.validate(req.query);
    if (error || value.from > value.to || Date.parse(value.to) - Date.parse(value.from) >= 93 * 86400000) {
      return res.status(400).json({ error: 'Укажите from и to в формате YYYY-MM-DD (до 93 дней) и корректный restaurantId' });
    }
    try {
      const report = await financeService.getSalesOverview({ ...value, ...actor.value });
      if (!report) return res.status(403).json({ error: 'Нет доступа к отчёту' });
      return res.json(report);
    } catch (err) {
      console.error('Ошибка отчёта о продажах', err);
      return res.status(500).json({ error: 'Ошибка отчёта о продажах' });
    }
  });

router.get('/reports/cash-daily', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });
    const reports = await financeService.getCashDailyReports({
      enterpriseId: isSuper ? undefined : req.enterpriseId,
      registerId: req.query.registerId as string,
      from: req.query.from as string,
      to: req.query.to as string
    });
    return res.json({ reports });
  } catch (error) { console.error('Cash daily reports error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

router.get('/reports/supplier-expenses', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });
    const report = await financeService.getSupplierExpensesReport({
      enterpriseId: isSuper ? undefined : req.enterpriseId,
      from: req.query.from as string,
      to: req.query.to as string
    });
    return res.json({ report });
  } catch (error) { console.error('Supplier expenses report error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

router.get('/reports/revenue', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const { dateFrom, dateTo, restaurantId } = req.query;
    if (!dateFrom || !dateTo) return res.status(400).json({ error: 'dateFrom and dateTo are required' });

    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });

    const report = await financeService.getRevenueReport({
      enterpriseId: isSuper ? undefined : req.enterpriseId,
      restaurantId: restaurantId as string,
      dateFrom: dateFrom as string,
      dateTo: dateTo as string
    });
    return res.json({ report });
  } catch (error) { console.error('Revenue report error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

router.get('/reports/pnl', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const { dateFrom, dateTo, restaurantId } = req.query;
    if (!dateFrom || !dateTo) return res.status(400).json({ error: 'dateFrom and dateTo are required' });

    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });

    const report = await financeService.getPnLReport({
      enterpriseId: isSuper ? undefined : req.enterpriseId,
      restaurantId: restaurantId as string,
      dateFrom: dateFrom as string,
      dateTo: dateTo as string
    });
    return res.json({ report });
  } catch (error) { console.error('PnL report error:', error); return res.status(500).json({ error: 'Internal server error' }); }
});

// ========== ОНЛАЙН-ОПЛАТА (YooKassa) ==========

router.post('/online-payment', authenticateUser, requireRole('admin', 'owner', 'manager', 'operator', 'waiter'), idempotencyCheck, async (req: Request, res: Response) => {
  try {
    const schema = Joi.object({
      orderId: Joi.string().uuid().required(),
      amount: Joi.number().positive().required(),
      customerEmail: Joi.string().email().optional(),
      items: Joi.array().items(Joi.object({
        name: Joi.string().max(128).required(),
        quantity: Joi.number().positive().required(),
        price: Joi.number().positive().required(),
        vatCode: Joi.number().integer().min(1).max(6).optional()
      })).min(1).required()
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const result = await financeService.initiateOnlinePayment({
      orderId: value.orderId,
      enterpriseId: req.enterpriseId,
      amount: value.amount,
      customerEmail: value.customerEmail,
      items: value.items
    });

    return res.status(201).json({
      paymentId: result.payment.id,
      confirmationUrl: result.confirmationUrl
    });
  } catch (err) {
    console.error('Initiate online payment error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// YooKassa webhook callback (no JWT auth -- verified by checking external_id existence)
router.post('/webhooks/yookassa', async (req: Request, res: Response) => {
  try {
    const payload = req.body;

    // Базовая валидация структуры вебхука
    if (!payload || !payload.event || !payload.object || !payload.object.id) {
      return res.status(400).json({ error: 'Invalid webhook payload' });
    }

    // Проверяем что object.id существует среди наших платежей (защита от подделки)
    const validEvents = ['payment.succeeded', 'payment.canceled', 'refund.succeeded'];
    if (!validEvents.includes(payload.event)) {
      // Неизвестный тип события -- просто подтверждаем получение
      return res.status(200).json({ status: 'ignored' });
    }

    await financeService.processPaymentWebhook(payload);
    return res.status(200).json({ status: 'ok' });
  } catch (err) {
    console.error('YooKassa webhook error:', err);
    // Возвращаем 200, чтобы YooKassa не повторяла уведомление при внутренней ошибке обработки
    // (повторная обработка может вызвать дублирование). Ошибку логируем.
    return res.status(200).json({ status: 'error_logged' });
  }
});

// Получение фискальных чеков по заказу
router.get('/fiscal-receipts/:orderId', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });
    const receipts = await financeService.getFiscalReceipts(req.params.orderId, isSuper ? undefined : req.enterpriseId);
    return res.json({ receipts });
  } catch (err) {
    console.error('Get fiscal receipts error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Регистрация фискального чека, пробитого на кассовом терминале (APK на АТОЛ Sigma).
// Касса печатает чек локально на своём ФР и присылает реквизиты сюда.
// Идемпотентно по idempotency-key: повтор после обрыва сети не создаст дубль.
router.post('/fiscal-receipts', authenticateUser, requireRole('admin', 'owner', 'manager', 'operator', 'waiter', 'cashier'), idempotencyCheck, async (req: Request, res: Response) => {
  try {
    const schema = Joi.object({
      orderId: Joi.string().uuid().required(),
      registerId: Joi.string().uuid().allow(null).optional(),
      receiptNumber: Joi.string().max(100).required(),
      fiscalSign: Joi.string().max(255).allow(null, '').optional(),
      fiscalDocumentNumber: Joi.string().max(100).allow(null, '').optional(),
      ofdUrl: Joi.string().max(500).allow(null, '').optional(),
      receiptType: Joi.string().valid('sale', 'refund').default('sale'),
      totalAmount: Joi.number().positive().required(),
      vatAmount: Joi.number().min(0).default(0)
    });
    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const isSuper = req.userRole === 'super_admin';
    if (!isSuper && !req.enterpriseId) return res.status(403).json({ error: 'Forbidden', message: 'Требуется контекст предприятия' });

    const receipt = await financeService.createFiscalReceipt({
      orderId: value.orderId,
      registerId: value.registerId || undefined,
      enterpriseId: isSuper ? undefined : req.enterpriseId,
      receiptNumber: value.receiptNumber,
      fiscalSign: value.fiscalSign || undefined,
      fiscalDocumentNumber: value.fiscalDocumentNumber || undefined,
      ofdUrl: value.ofdUrl || undefined,
      receiptType: value.receiptType,
      totalAmount: value.totalAmount,
      vatAmount: value.vatAmount
    });
    return res.status(201).json({ receipt });
  } catch (err) {
    console.error('Create fiscal receipt error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ========== ЭКСПОРТ 1С ==========

router.get('/exports/sales', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    if (!req.enterpriseId) return res.status(400).json({ error: 'enterpriseId is required' });
    const { dateFrom, dateTo } = req.query;
    if (!dateFrom || !dateTo) return res.status(400).json({ error: 'dateFrom and dateTo are required' });

    const { xml, recordsCount } = await exportService.exportSales({
      enterpriseId: req.enterpriseId,
      dateFrom: dateFrom as string,
      dateTo: dateTo as string,
      exportedBy: req.userId,
    });

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="sales_${dateFrom}_${dateTo}.xml"`);
    res.setHeader('X-Records-Count', String(recordsCount));
    return res.send(xml);
  } catch (error) {
    console.error('Export sales error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/exports/expenses', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    if (!req.enterpriseId) return res.status(400).json({ error: 'enterpriseId is required' });
    const { dateFrom, dateTo } = req.query;
    if (!dateFrom || !dateTo) return res.status(400).json({ error: 'dateFrom and dateTo are required' });

    const { xml, recordsCount } = await exportService.exportExpenses({
      enterpriseId: req.enterpriseId,
      dateFrom: dateFrom as string,
      dateTo: dateTo as string,
      exportedBy: req.userId,
    });

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="expenses_${dateFrom}_${dateTo}.xml"`);
    res.setHeader('X-Records-Count', String(recordsCount));
    return res.send(xml);
  } catch (error) {
    console.error('Export expenses error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/exports/history', authenticateUser, requireRole('admin', 'owner', 'manager'), async (req: Request, res: Response) => {
  try {
    if (!req.enterpriseId) return res.status(400).json({ error: 'enterpriseId is required' });

    const exports = await exportService.listExports(req.enterpriseId);
    return res.json({ exports });
  } catch (error) {
    console.error('List exports error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
