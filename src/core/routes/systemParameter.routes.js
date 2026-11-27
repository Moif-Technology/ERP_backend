import { Router } from 'express';
import { authMiddleware } from '../../middleware/authMiddleware.js';
import { requirePermission } from '../../middleware/entitlementMiddleware.js';
import * as ctrl from '../controllers/systemParameter.controller.js';

export const systemParameterRouter = Router();

systemParameterRouter.use(authMiddleware);
systemParameterRouter.get('/',           requirePermission('core.settings.view'), ctrl.getAll);
// POS settings (receipt layout, discount prompt, customer display…) are read by every till at login,
// and POS Cashier roles have no core.settings.view. Reading POS is open to any staff of the company;
// editing still needs core.settings.edit.
const canViewModule = (req, res, next) =>
  String(req.params.module).toUpperCase() === 'POS' ? next() : requirePermission('core.settings.view')(req, res, next);
systemParameterRouter.get('/:module',    canViewModule, ctrl.getModule);
systemParameterRouter.put('/:module',    requirePermission('core.settings.edit'), ctrl.updateModule);
