/**
 * Billing controller handles HTTP requests/responses for billing routes
 */
import { PaymentStatus, UserRole } from "@prisma/client";
import { Request, Response } from "express";
import { actorFrom } from "../../utils/actor";
import { ApiError } from "../../utils/ApiError";
import {
  createPricingRule,
  deletePricingRule,
  estimateSessionCost,
  getAllPayments,
  getAllPricingRules,
  getPaymentEvents,
  getPaymentById,
  getPaymentsByUserId,
  getPricingRuleById,
  refundPayment,
  resolvePayment,
  retryPayment,
  updatePricingRule,
} from "./billing.service";

/**
 * Get all pricing rules
 * GET /api/billing/pricing
 */
export async function getPricingRulesController(_req: Request, res: Response) {
  // get all pricing rules
  const pricingRules = await getAllPricingRules();

  return res.status(200).json({
    success: true,
    data: pricingRules,
  });
}

/**
 * Get a pricing rule by its id
 * GET /api/billing/pricing/:id
 */
export async function getPricingRuleByIdController(
  req: Request,
  res: Response,
) {
  // check if pricing rule id is valid
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid pricing rule id");
  }
  // check if pricing rule exists
  const pricingRule = await getPricingRuleById(id);
  if (!pricingRule) {
    throw new ApiError(404, "Pricing rule not found");
  }

  return res.status(200).json({
    success: true,
    data: pricingRule,
  });
}

/**
 * Create a pricing rule
 * POST /api/billing/pricing
 */
export async function createPricingRuleController(req: Request, res: Response) {
  // create a pricing rule
  const pricingRule = await createPricingRule(req.body);

  return res.status(201).json({
    success: true,
    data: pricingRule,
  });
}

/**
 * Update a pricing rule by its id
 * PUT /api/billing/pricing/:id
 */
export async function updatePricingRuleController(req: Request, res: Response) {
  // check if pricing rule id is valid
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid pricing rule id");
  }

  // update a pricing rule
  const pricingRule = await updatePricingRule(id, req.body);

  return res.status(200).json({
    success: true,
    data: pricingRule,
  });
}

/**
 * Delete a pricing rule by its id
 * DELETE /api/billing/pricing/:id
 */
export async function deletePricingRuleController(req: Request, res: Response) {
  // check if pricing rule id is valid
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid pricing rule id");
  }

  // delete a pricing rule
  await deletePricingRule(id);

  return res.status(200).json({
    success: true,
    message: "Pricing rule deleted successfully",
  });
}

/**
 * Estimate session cost
 * GET /api/billing/pricing/estimate
 */
export async function estimateSessionCostController(
  req: Request,
  res: Response,
) {
  // get estimate the cost of a session
  // query parameters: stationId, chargerId, durationMinutes, kwhDelivered
  const estimate = await estimateSessionCost({
    stationId: req.query.stationId as string,
    chargerId: req.query.chargerId as string,
    durationMinutes: Number(req.query.durationMinutes),
    kwhDelivered: req.query.kwhDelivered
      ? Number(req.query.kwhDelivered)
      : undefined,
  });

  return res.status(200).json({
    success: true,
    data: estimate,
  });
}

/**
 * Get all payments
 * GET /api/billing/payments
 */
export async function getPaymentsController(_req: Request, res: Response) {
  // get all payments
  const payments = await getAllPayments();

  return res.status(200).json({
    success: true,
    data: payments,
  });
}

/**
 * Get current user's payments
 * GET /api/billing/payments/me
 */
export async function getMyPaymentsController(req: Request, res: Response) {
  // get user id from request
  const userId = req.user?.id;

  // if user is not authenticated, throw an error
  if (!userId) {
    throw new ApiError(401, "Authentication required");
  }

  // get payments by user id
  const payments = await getPaymentsByUserId(userId);

  return res.status(200).json({
    success: true,
    data: payments,
  });
}

/**
 * Get a payment by its id
 * GET /api/billing/payments/:id
 */
export async function getPaymentByIdController(req: Request, res: Response) {
  // check if payment id is valid
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid payment id");
  }

  // check if payment exists
  const payment = await getPaymentById(id);
  if (!payment) {
    throw new ApiError(404, "Payment not found");
  }
  // if this user is a customer, check if the user is the customer of the payment
  if (req.user?.role === UserRole.CUSTOMER && payment.userId !== req.user.id) {
    throw new ApiError(403, "Do not have permission to access this payment");
  }

  return res.status(200).json({
    success: true,
    data: payment,
  });
}

/**
 * Request a full refund of a payment by its id
 * POST /api/billing/payments/:id/refund
 * 200 when refunded, 202 while the provider's outcome is still uncertain (REFUND_PENDING),
 * 409 when ineligible, rejected by the provider, or waiting for review
 */
export async function refundPaymentController(req: Request, res: Response) {
  // check if payment id is valid
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid payment id");
  }

  // request a full refund; no body is fine, and a refund still being settled is 202
  const payment = await refundPayment(id, actorFrom(req), req.body?.note);

  return res.status(payment.status === PaymentStatus.REFUNDED ? 200 : 202).json({
    success: true,
    data: payment,
  });
}

/**
 * Retry a declined payment with a new generation
 * POST /api/billing/payments/:id/retry
 */
export async function retryPaymentController(req: Request, res: Response) {
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid payment id");
  }

  const payment = await retryPayment(id, actorFrom(req), req.body.note);

  return res.status(200).json({ success: true, data: payment });
}

/**
 * Resolve a payment that waits for a person
 * POST /api/billing/payments/:id/resolve
 */
export async function resolvePaymentController(req: Request, res: Response) {
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid payment id");
  }

  const payment = await resolvePayment(id, actorFrom(req), req.body);

  return res.status(200).json({ success: true, data: payment });
}

/**
 * Audit trail of a payment
 * GET /api/billing/payments/:id/events
 */
export async function getPaymentEventsController(req: Request, res: Response) {
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid payment id");
  }

  return res.status(200).json({ success: true, data: await getPaymentEvents(id) });
}
