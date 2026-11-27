import { Router } from 'express';
import * as ctrl from '../controllers/asset.controller.js';
import { authMiddleware } from '../../middleware/authMiddleware.js';
import { requireFeature, requireAnyFeature } from '../../middleware/entitlementMiddleware.js';

// Mounted at /api/asset
export const assetRouter = Router();
assetRouter.use(authMiddleware);
assetRouter.use(requireFeature('asset'));

const masters   = requireFeature('asset.masters');
const register  = requireFeature('asset.register');
const movements = requireFeature('asset.movements');
const reports   = requireFeature('asset.reports');
const anyAsset  = requireAnyFeature(['asset.masters', 'asset.register', 'asset.movements', 'asset.reports']);

// Lookups any asset screen needs
assetRouter.get('/categories', anyAsset, ctrl.listCategories);
assetRouter.get('/reasons', anyAsset, ctrl.listReasons);
assetRouter.get('/employees', anyAsset, ctrl.listEmployees);

// Masters
assetRouter.post('/categories', masters, ctrl.createCategory);
assetRouter.put('/categories/:id', masters, ctrl.updateCategory);
assetRouter.delete('/categories/:id', masters, ctrl.deleteCategory);
assetRouter.post('/reasons', masters, ctrl.createReason);
assetRouter.put('/reasons/:id', masters, ctrl.updateReason);
assetRouter.delete('/reasons/:id', masters, ctrl.deleteReason);

// Register
assetRouter.get('/assets', anyAsset, ctrl.listAssets);
assetRouter.get('/assets/summary', anyAsset, ctrl.summary);
assetRouter.get('/assets/scan/:code', anyAsset, ctrl.scan);
assetRouter.get('/assets/:id', anyAsset, ctrl.getAsset);
assetRouter.post('/assets', register, ctrl.createAsset);
assetRouter.put('/assets/:id', register, ctrl.updateAsset);
assetRouter.delete('/assets/:id', register, ctrl.deleteAsset);

// Movements
assetRouter.post('/movements/out', movements, ctrl.scanOut);
assetRouter.post('/movements/in', movements, ctrl.scanIn);
assetRouter.post('/assets/:id/status', movements, ctrl.changeStatus);
assetRouter.post('/assets/:id/transfer', movements, ctrl.transfer);

// Reports
assetRouter.get('/reports/movements', reports, ctrl.movementReport);
