import { Router } from 'express';
import * as ctrl from '../controllers/stationAllocation.controller.js';
import { authMiddleware } from '../../middleware/authMiddleware.js';
import { requireFeature, requirePermission } from '../../middleware/entitlementMiddleware.js';

export const stationAllocationRouter = Router();

// Per-station selling limits are set from the product page: product master only
// (POS product search must not grant these back-office writes).
const productFeature = requireFeature('backoffice.product_master');
const canView = requirePermission('backoffice.product_master.view');
const canEdit = requirePermission('backoffice.product_master.edit');

stationAllocationRouter.use(authMiddleware);

stationAllocationRouter.get('/',                      productFeature, canView, ctrl.getForProduct);
stationAllocationRouter.put('/',                      productFeature, canEdit, ctrl.saveForProduct);
stationAllocationRouter.get('/requests',              productFeature, canView, ctrl.listRequests);
stationAllocationRouter.post('/requests/:id/resolve', productFeature, canEdit, ctrl.resolveRequest);
