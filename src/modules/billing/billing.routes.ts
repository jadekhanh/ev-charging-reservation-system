/**
 * Billing routes creates router for pricing and payments module
 */
import { UserRole } from "@prisma/client";
import { Router } from "express";
import { asyncHandler } from "../../middleware/asyncHandler";
import { allowRole, requireAuth } from "../../middleware/auth.middleware";
import { validateRequest } from "../../middleware/validateRequest.middleware";
import {
  createPricingRuleController,
  deletePricingRuleController,
  estimateSessionCostController,
  getMyPaymentsController,
  getPaymentEventsController,
  getPaymentByIdController,
  getPaymentsController,
  getPricingRuleByIdController,
  getPricingRulesController,
  refundPaymentController,
  resolvePaymentController,
  retryPaymentController,
  updatePricingRuleController,
} from "./billing.controller";
import {
  createPricingRuleSchema,
  estimateSessionCostSchema,
  refundPaymentSchema,
  resolvePaymentSchema,
  retryPaymentSchema,
  updatePricingRuleSchema,
} from "./billing.schema";

const router = Router();

/**
 * Get all pricing rules
 * GET /api/billing/pricing
 */
router.get(
  "/pricing",
  requireAuth,
  allowRole(UserRole.ADMIN, UserRole.CUSTOMER),
  asyncHandler(getPricingRulesController),
);

/**
 * Estimate session cost
 * GET /api/billing/pricing/estimate
 */
router.get(
  "/pricing/estimate",
  requireAuth,
  allowRole(UserRole.ADMIN, UserRole.CUSTOMER),
  validateRequest(estimateSessionCostSchema, "query"),
  asyncHandler(estimateSessionCostController),
);

/**
 * Get a pricing rule by its id
 * GET /api/billing/pricing/:id
 * Only accessible to admins
 */
router.get(
  "/pricing/:id",
  requireAuth,
  allowRole(UserRole.ADMIN),
  asyncHandler(getPricingRuleByIdController),
);

/**
 * Create a pricing rule
 * POST /api/billing/pricing
 * Only accessible to admins
 */
router.post(
  "/pricing",
  requireAuth,
  allowRole(UserRole.ADMIN),
  validateRequest(createPricingRuleSchema),
  asyncHandler(createPricingRuleController),
);

/**
 * Update a pricing rule by its id
 * PUT /api/billing/pricing/:id
 * Only accessible to admins
 */
router.put(
  "/pricing/:id",
  requireAuth,
  allowRole(UserRole.ADMIN),
  validateRequest(updatePricingRuleSchema),
  asyncHandler(updatePricingRuleController),
);

/**
 * Delete a pricing rule by its id
 * DELETE /api/billing/pricing/:id
 * Only accessible to admins
 */
router.delete(
  "/pricing/:id",
  requireAuth,
  allowRole(UserRole.ADMIN),
  asyncHandler(deletePricingRuleController),
);

/**
 * Get all payments
 * GET /api/billing/payments
 * Only accessible to admins
 */
router.get(
  "/payments",
  requireAuth,
  allowRole(UserRole.ADMIN),
  asyncHandler(getPaymentsController),
);

/**
 * Get current user's payments
 * GET /api/billing/payments/me
 */
router.get(
  "/payments/me",
  requireAuth,
  allowRole(UserRole.ADMIN, UserRole.CUSTOMER),
  asyncHandler(getMyPaymentsController),
);

/**
 * Get a payment by its id
 * GET /api/billing/payments/:id
 */
router.get(
  "/payments/:id",
  requireAuth,
  allowRole(UserRole.ADMIN, UserRole.CUSTOMER),
  asyncHandler(getPaymentByIdController),
);

/**
 * Request a full refund of a payment by its id
 * POST /api/billing/payments/:id/refund
 * Only accessible to admins; the role is checked again inside the transaction
 */
router.post(
  "/payments/:id/refund",
  requireAuth,
  allowRole(UserRole.ADMIN),
  validateRequest(refundPaymentSchema),
  asyncHandler(refundPaymentController),
);

/**
 * Retry a definitively declined payment: starts a new generation (new idempotency key)
 * POST /api/billing/payments/:id/retry
 * Only accessible to admins; the role is checked again inside the transaction
 */
router.post(
  "/payments/:id/retry",
  requireAuth,
  allowRole(UserRole.ADMIN),
  validateRequest(retryPaymentSchema),
  asyncHandler(retryPaymentController),
);

/**
 * Resolve a payment waiting for review: PAID (verified with the provider), PRICE or WAIVE for
 * charges; REFUNDED (verified with the provider) for an unknown refund outcome
 * POST /api/billing/payments/:id/resolve
 * Only accessible to admins; the role is checked again inside the transaction
 */
router.post(
  "/payments/:id/resolve",
  requireAuth,
  allowRole(UserRole.ADMIN),
  validateRequest(resolvePaymentSchema),
  asyncHandler(resolvePaymentController),
);

/**
 * Audit trail of a payment
 * GET /api/billing/payments/:id/events
 * Only accessible to admins
 */
router.get(
  "/payments/:id/events",
  requireAuth,
  allowRole(UserRole.ADMIN),
  asyncHandler(getPaymentEventsController),
);

export default router;
