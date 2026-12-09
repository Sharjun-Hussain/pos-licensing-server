const express = require('express');
const router = express.Router();
const licenseController = require('../controllers/licenseController');
const authMiddleware = require('../middleware/auth');

// Public App Endpoints
router.post('/activate', licenseController.activate);
router.post('/sync', licenseController.sync);

// Protected Admin Endpoints
router.get('/admin/list', authMiddleware, licenseController.list);
router.post('/admin/generate', authMiddleware, licenseController.generate);
router.post('/admin/reset', authMiddleware, licenseController.reset);
router.post('/admin/renew', authMiddleware, licenseController.renew);
router.post('/admin/revoke', authMiddleware, licenseController.revoke);
router.post('/admin/seats', authMiddleware, licenseController.updateSeats);
router.post('/admin/delete', authMiddleware, licenseController.remove);
router.get('/admin/renewal-history', authMiddleware, licenseController.renewalHistory);
router.get('/admin/logs', authMiddleware, licenseController.logs);
router.get('/admin/logs/:key', authMiddleware, licenseController.getLicenseLogs);

module.exports = router;
