import "server-only"

import { Prisma } from "@/generated/prisma/client"
import { isPrepaidMethod, prepaidDiscountFor, shippingFor } from "@/lib/checkout-rules"
import { markRecordingConverted } from "@/lib/server/analytics/recordings"
import { getCurrentUser } from "@/lib/server/dal/auth"
import { calculateGst } from "@/lib/server/dal/taxes"
import { getPrisma } from "@/lib/server/db"
import { guestEmailForPhone, indianMobileDigits } from "@/lib/guest-checkout"
import { clearUserCart, resolveCartLines } from "@/lib/server/services/cart"
import type { CheckoutInput } from "@/lib/validations/checkout"

export class CheckoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CheckoutError"
  }
}

type CodeDiscount = {
  id: string
  code: string
  amount: number
  freeShipping: boolean
}

async function resolvePromoCode(
  tx: Prisma.TransactionClient,
  code: string | undefined,
  subtotal: number,
  quantity: number,
): Promise<CodeDiscount | null> {
  if (!code || !code.trim()) return null

  const trimmed = code.trim()
  const now = new Date()
  const discount = await tx.discount.findFirst({
    where: {
      code: { equals: trimmed, mode: "insensitive" },
      method: "CODE",
      status: "ACTIVE",
      startsAt: { lte: now },
      OR: [{ endsAt: null }, { endsAt: { gt: now } }],
    },
    select: {
      id: true,
      code: true,
      type: true,
      valueType: true,
      value: true,
      appliesTo: true,
      minimumType: true,
      minimumAmount: true,
      minimumQuantity: true,
      usageLimit: true,
      usageCount: true,
    },
  })

  if (!discount || !discount.code) return null
  if (discount.usageLimit !== null && discount.usageCount >= discount.usageLimit) return null
  if (discount.minimumType === "AMOUNT" && discount.minimumAmount && subtotal < Number(discount.minimumAmount)) {
    return null
  }
  if (discount.minimumType === "QUANTITY" && discount.minimumQuantity && quantity < discount.minimumQuantity) {
    return null
  }

  if (discount.type === "FREE_SHIPPING") {
    return { id: discount.id, code: discount.code, amount: 0, freeShipping: true }
  }

  // Product/collection-scoped and buy-x-get-y codes need line-level rules that
  // the storefront UI does not surface yet; only order-wide codes apply here.
  if (discount.type === "BUY_X_GET_Y" || discount.appliesTo !== "ALL") {
    return null
  }

  const value = discount.value ? Number(discount.value) : 0
  let amount = 0
  if (discount.valueType === "PERCENTAGE") {
    amount = Math.round((subtotal * value) / 100)
  } else if (discount.valueType === "FIXED") {
    amount = Math.min(subtotal, Math.round(value))
  }

  return { id: discount.id, code: discount.code, amount, freeShipping: false }
}

export type PromoValidationResult =
  | {
      valid: true
      id: string
      code: string
      title: string
      amount: number
      freeShipping: boolean
      discountType: string
      valueType: string
      value: number
      description: string
    }
  | {
      valid: false
      message: string
    }

export async function verifyPromoCode(
  rawCode: string | undefined,
  subtotal: number,
  quantity: number,
): Promise<PromoValidationResult> {
  const code = rawCode?.trim()
  if (!code) {
    return { valid: false, message: "Please enter a promo code." }
  }

  const prisma = getPrisma()
  const discount = await prisma.discount.findFirst({
    where: {
      code: { equals: code, mode: "insensitive" },
      method: "CODE",
    },
    select: {
      id: true,
      title: true,
      code: true,
      status: true,
      type: true,
      valueType: true,
      value: true,
      appliesTo: true,
      minimumType: true,
      minimumAmount: true,
      minimumQuantity: true,
      usageLimit: true,
      usageCount: true,
      startsAt: true,
      endsAt: true,
    },
  })

  if (!discount || !discount.code) {
    return { valid: false, message: `Promo code "${code}" is not valid.` }
  }

  if (discount.status !== "ACTIVE") {
    return { valid: false, message: `Promo code "${code}" is inactive.` }
  }

  const now = new Date()
  if (discount.startsAt && discount.startsAt > now) {
    return { valid: false, message: `Promo code "${code}" is not active yet.` }
  }

  if (discount.endsAt && discount.endsAt <= now) {
    return { valid: false, message: `Promo code "${code}" has expired.` }
  }

  if (discount.usageLimit !== null && discount.usageCount >= discount.usageLimit) {
    return { valid: false, message: `Promo code "${code}" usage limit has been reached.` }
  }

  if (discount.minimumType === "AMOUNT" && discount.minimumAmount && subtotal < Number(discount.minimumAmount)) {
    return {
      valid: false,
      message: `Minimum order of ₹${Number(discount.minimumAmount).toLocaleString("en-IN")} required for this code.`,
    }
  }

  if (discount.minimumType === "QUANTITY" && discount.minimumQuantity && quantity < discount.minimumQuantity) {
    return {
      valid: false,
      message: `Minimum of ${discount.minimumQuantity} item${discount.minimumQuantity > 1 ? "s" : ""} required for this code.`,
    }
  }

  if (discount.type === "BUY_X_GET_Y") {
    return { valid: false, message: "Buy X Get Y discounts cannot be applied at checkout directly." }
  }

  if (discount.appliesTo !== "ALL") {
    return { valid: false, message: "This discount code applies only to selected items." }
  }

  if (discount.type === "FREE_SHIPPING") {
    return {
      valid: true,
      id: discount.id,
      code: discount.code,
      title: discount.title,
      amount: 0,
      freeShipping: true,
      discountType: discount.type,
      valueType: discount.valueType,
      value: 0,
      description: "Free shipping applied",
    }
  }

  const value = discount.value ? Number(discount.value) : 0
  let amount = 0
  let description = ""

  if (discount.valueType === "PERCENTAGE") {
    amount = Math.round((subtotal * value) / 100)
    description = `${value}% off applied (-₹${amount.toLocaleString("en-IN")})`
  } else if (discount.valueType === "FIXED") {
    amount = Math.min(subtotal, Math.round(value))
    description = `₹${value.toLocaleString("en-IN")} off applied (-₹${amount.toLocaleString("en-IN")})`
  }

  return {
    valid: true,
    id: discount.id,
    code: discount.code,
    title: discount.title,
    amount,
    freeShipping: false,
    discountType: discount.type,
    valueType: discount.valueType,
    value,
    description,
  }
}


export type PlacedOrder = {
  id: string
  number: number
  userId: string | null
  email: string
  total: number
  /** Advance paid online on a cash-on-delivery order (0 otherwise). */
  codAdvancePaid: number
}

export type RazorpayPaymentDetails = {
  razorpayOrderId?: string
  razorpayPaymentId?: string
  razorpaySignature?: string
  paidAt?: string
}

export type PlaceOrderOptions = {
  status?: "PENDING" | "CONFIRMED"
  paymentMethod?: string
  paymentStatus?: "UNPAID" | "PARTIALLY_PAID" | "PAID"
  paymentDetails?: RazorpayPaymentDetails
  /** Cash on delivery: the advance the shopper already paid online. */
  codAdvancePaid?: number
}

/**
 * How a verified Razorpay payment becomes an order. A prepaid checkout is paid in full;
 * a cash-on-delivery checkout paid only the advance, and the rest is due on delivery.
 * Shared by the checkout confirmation and the Razorpay webhook.
 */
export function razorpayPlacementOptions(
  checkout: CheckoutInput,
  paymentDetails: RazorpayPaymentDetails,
  amountPaid: number | undefined,
): PlaceOrderOptions {
  if (isPrepaidMethod(checkout.paymentMethod)) {
    return { status: "CONFIRMED", paymentStatus: "PAID", paymentMethod: "RAZORPAY", paymentDetails }
  }
  return {
    status: "PENDING",
    paymentStatus: "PARTIALLY_PAID",
    paymentMethod: "COD",
    paymentDetails,
    codAdvancePaid: amountPaid,
  }
}

function roundMoney(value: number) {
  return Math.round(value * 100) / 100
}

export type CheckoutSummary = {
  subtotal: number
  /** Total discount applied (prepaid or promo, whichever is larger). */
  discount: number
  prepaidDiscount: number
  promoDiscount: number
  promoCode: string | null
  freeShipping: boolean
  shipping: number
  shippingLabel: string
  tax: number
  total: number
  /** Every item allows cash on delivery (Admin → product → Cash on delivery). */
  codAvailable: boolean
  /** Items that don't allow cash on delivery (empty when codAvailable). */
  codUnavailableItems: string[]
  /** Advance to pay online for a cash-on-delivery order (per-unit advance × quantity, at most the total). */
  codAdvance: number
  /** Amount charged online now: the full total when prepaid, the advance when cash on delivery. */
  payNow: number
  /** Amount collected in cash on delivery (0 when prepaid). */
  payOnDelivery: number
  lines: {
    productId: string
    variantId: string
    title: string
    sku: string
    quantity: number
    unitPrice: number
    lineTotal: number
  }[]
}

type ResolvedLines = Awaited<ReturnType<typeof resolveCartLines>>

/**
 * Prices a checkout inside a transaction: resolves variants, checks stock,
 * applies the Pubesto rules (free shipping from Rs 500, 10% prepaid discount,
 * promo codes) and computes GST. Shared by the summary and the order itself.
 */
async function priceCheckout(tx: Prisma.TransactionClient, input: CheckoutInput, paymentMethod: string) {
  const [lines, taxSetting] = await Promise.all([
    resolveCartLines(tx, input.items),
    tx.taxSetting.findFirst(),
  ])

  for (const line of lines) {
    if (!line.product || !line.variant) {
      throw new CheckoutError(line.reason ?? "An item in your cart is no longer available.")
    }
    if (line.product.status !== "ACTIVE") {
      throw new CheckoutError(`${line.product.title} is no longer available.`)
    }
  }

  // Merge duplicate variant lines and check stock once per SKU.
  const merged = new Map<string, { line: ResolvedLines[number]; quantity: number }>()
  for (const line of lines) {
    const key = line.variant!.id
    const existing = merged.get(key)
    if (existing) {
      existing.quantity += line.input.quantity
    } else {
      merged.set(key, { line, quantity: line.input.quantity })
    }
  }

  const labelOf = (line: ResolvedLines[number]) =>
    line.variant!.title && line.variant!.title !== "Default"
      ? `${line.product!.title} (${line.variant!.title})`
      : line.product!.title

  for (const { line, quantity } of merged.values()) {
    if (line.variant!.inventoryQuantity < quantity) {
      const left = line.variant!.inventoryQuantity
      throw new CheckoutError(
        left > 0 ? `Only ${left} left of ${labelOf(line)}.` : `${labelOf(line)} just sold out.`,
      )
    }
  }

  const originState = taxSetting?.originState ?? "Delhi"
  const defaultRate = taxSetting?.defaultGstRate ? Number(taxSetting.defaultGstRate) : 18
  const defaultHsn = taxSetting?.defaultHsn ?? ""
  const priceInclusive = taxSetting?.priceInclusive ?? true

  const subtotal = [...merged.values()].reduce(
    (sum, { line, quantity }) => sum + Number(line.variant!.price) * quantity,
    0,
  )
  const totalQuantity = [...merged.values()].reduce((sum, { quantity }) => sum + quantity, 0)

  const promo = await resolvePromoCode(tx, input.promoCode, subtotal, totalQuantity)
  const prepaidDiscount = prepaidDiscountFor(subtotal, paymentMethod)
  const promoDiscount = promo?.amount ?? 0
  // One order-level discount: whichever saves the shopper more. Free-shipping
  // codes combine with the prepaid discount.
  const usePromoAmount = promoDiscount > prepaidDiscount
  const discount = usePromoAmount ? promoDiscount : prepaidDiscount
  const appliedPromo = promo && (usePromoAmount || promo.freeShipping) ? promo : null

  const shippingRule = shippingFor(subtotal)
  const freeShipping = Boolean(promo?.freeShipping)
  const shipping = freeShipping ? 0 : shippingRule.price
  const total = Math.max(0, subtotal - discount + shipping)

  // Cash on delivery is offered only when every item allows it. The advance is set per
  // unit by the admin and is paid online before the order is placed.
  const codUnavailableItems = [...merged.values()]
    .filter(({ line }) => !line.product!.codEnabled)
    .map(({ line }) => labelOf(line))
  const codAvailable = codUnavailableItems.length === 0
  const codAdvanceSum = [...merged.values()].reduce(
    (sum, { line, quantity }) => sum + Number(line.product!.codAdvanceAmount ?? 0) * quantity,
    0,
  )
  const codAdvance = roundMoney(Math.min(Math.max(0, codAdvanceSum), total))
  const prepaid = isPrepaidMethod(paymentMethod)
  const payNow = prepaid ? total : codAdvance
  const payOnDelivery = roundMoney(total - payNow)

  // Spread the discount across lines so GST is computed on what was paid.
  const factor = subtotal > 0 ? (subtotal - discount) / subtotal : 1

  let tax = 0
  let cgst = 0
  let sgst = 0
  let igst = 0
  const items = [...merged.values()].map(({ line, quantity }) => {
    const variant = line.variant!
    const product = line.product!
    const lineTotal = Number(variant.price) * quantity
    const taxable = Number((lineTotal * factor).toFixed(2))
    const rate = product.isTaxExempt
      ? 0
      : product.taxRate !== null && product.taxRate !== undefined
        ? Number(product.taxRate)
        : defaultRate
    const gst = calculateGst(taxable, rate, priceInclusive, originState, input.state)
    tax += gst.totalGst
    cgst += gst.cgst
    sgst += gst.sgst
    igst += gst.igst

    return {
      productId: product.id,
      variantId: variant.id,
      title: variant.title === "Default" ? product.title : `${product.title} · ${variant.title}`,
      sku: variant.sku,
      quantity,
      unitPrice: Number(variant.price),
      lineTotal,
      taxRate: rate,
      tax: gst.totalGst,
      hsnCode: product.hsnCode || defaultHsn || null,
    }
  })

  return {
    merged,
    items,
    promo: appliedPromo,
    summary: {
      subtotal,
      discount,
      prepaidDiscount: usePromoAmount ? 0 : prepaidDiscount,
      promoDiscount: usePromoAmount ? promoDiscount : 0,
      promoCode: appliedPromo?.code ?? null,
      freeShipping,
      shipping,
      shippingLabel: freeShipping ? "Free Shipping (code)" : shippingRule.label,
      tax: Number(tax.toFixed(2)),
      total,
      codAvailable,
      codUnavailableItems,
      codAdvance,
      payNow,
      payOnDelivery,
      lines: items.map(({ productId, variantId, title, sku, quantity, unitPrice, lineTotal }) => ({
        productId,
        variantId,
        title,
        sku,
        quantity,
        unitPrice,
        lineTotal,
      })),
    } satisfies CheckoutSummary,
    gst: { cgst, sgst, igst },
    taxContext: { originState, priceInclusive },
  }
}

/**
 * Finds the account for a guest checkout by email, or by phone when no email was given,
 * and creates one if none exists. The shopper is not signed in: matching an existing
 * account only attaches the order to it, exactly as ordering with that email did before.
 */
async function findOrCreateCustomer(
  tx: Prisma.TransactionClient,
  input: CheckoutInput,
  name: string,
): Promise<{ id: string }> {
  const email = input.email.trim().toLowerCase()
  if (email) {
    const byEmail = await tx.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
      select: { id: true },
    })
    if (byEmail) return byEmail
  } else {
    const mobile = indianMobileDigits(input.phone)
    if (mobile.length === 10) {
      const byPhone = await tx.user.findFirst({
        where: { phone: { endsWith: mobile } },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      })
      if (byPhone) return byPhone
    }
  }

  const accountEmail = email || guestEmailForPhone(input.phone)
  return tx.user.upsert({
    where: { email: accountEmail },
    update: {},
    create: {
      name: name || "Customer",
      email: accountEmail,
      emailVerified: false,
      phone: input.phone,
    },
    select: { id: true },
  })
}

/**
 * Turns a storefront checkout submission into a real order. Prices, tax,
 * discounts and stock are all resolved from the database inside one
 * transaction; the client-supplied totals are ignored.
 */
export async function placeStorefrontOrder(
  input: CheckoutInput,
  options?: PlaceOrderOptions,
): Promise<PlacedOrder> {
  const user = await getCurrentUser()
  const prisma = getPrisma()
  const paymentMethod = options?.paymentMethod ?? input.paymentMethod

  const placed = await prisma.$transaction(async (tx) => {
    // A Razorpay payment is only ever turned into one order, even if the
    // browser confirms twice or the webhook arrives first.
    if (options?.paymentDetails?.razorpayOrderId) {
      const already = await tx.order.findUnique({
        where: { razorpayOrderId: options.paymentDetails.razorpayOrderId },
        select: { id: true, number: true, userId: true, email: true, total: true, codAdvancePaid: true },
      })
      if (already) return already
    }

    const priced = await priceCheckout(tx, input, paymentMethod)
    const { summary, items, promo, gst, taxContext } = priced

    // Cash on delivery: every item must allow it, and any advance must already be paid.
    let paymentStatus = options?.paymentStatus ?? "UNPAID"
    let codAdvancePaid = 0
    if (!isPrepaidMethod(paymentMethod)) {
      const alreadyPaid = paymentStatus !== "UNPAID"
      if (!summary.codAvailable && !alreadyPaid) {
        throw new CheckoutError(
          `Cash on delivery isn't available for ${summary.codUnavailableItems.join(", ")}. Please pay online.`,
        )
      }
      codAdvancePaid = roundMoney(options?.codAdvancePaid ?? (alreadyPaid ? summary.codAdvance : 0))
      if (!alreadyPaid && summary.codAdvance > 0) {
        throw new CheckoutError(
          `Pay the ₹${summary.codAdvance.toLocaleString("en-IN")} advance online to place a cash on delivery order.`,
        )
      }
      // The advance covered everything (e.g. a promo brought the total down): nothing due.
      if (alreadyPaid) paymentStatus = codAdvancePaid >= summary.total ? "PAID" : "PARTIALLY_PAID"
    }

    const customerName = `${input.firstName} ${input.lastName}`.trim()
    const shippingAddress = {
      name: customerName,
      address1: input.address1,
      address2: input.address2 || undefined,
      city: input.city,
      state: input.state,
      postalCode: input.postalCode,
      country: input.country,
      phone: input.phone,
    }

    // Guests (not logged in) get an account in the background, so the order still has a
    // customer, saved address and history if they sign in later.
    const customerUser = user ?? (await findOrCreateCustomer(tx, input, customerName))
    // Phone-only guests get a stand-in email that never receives mail (lib/guest-checkout.ts).
    const orderEmail = input.email || (user ? user.email : "") || guestEmailForPhone(input.phone)

    const order = await tx.order.create({
      data: {
        userId: customerUser?.id ?? null,
        email: orderEmail,
        phone: input.phone,
        status: options?.status ?? "PENDING",
        paymentStatus,
        codAdvancePaid: new Prisma.Decimal(codAdvancePaid),
        razorpayOrderId: options?.paymentDetails?.razorpayOrderId ?? null,
        razorpayPaymentId: options?.paymentDetails?.razorpayPaymentId ?? null,
        source: "STOREFRONT",
        currency: "INR",
        subtotal: new Prisma.Decimal(summary.subtotal),
        discount: new Prisma.Decimal(summary.discount),
        shipping: new Prisma.Decimal(summary.shipping),
        tax: new Prisma.Decimal(summary.tax.toFixed(2)),
        cgst: new Prisma.Decimal(gst.cgst.toFixed(2)),
        sgst: new Prisma.Decimal(gst.sgst.toFixed(2)),
        igst: new Prisma.Decimal(gst.igst.toFixed(2)),
        total: new Prisma.Decimal(summary.total),
        taxDetails: {
          originState: taxContext.originState,
          destinationState: input.state,
          priceInclusive: taxContext.priceInclusive,
          prepaidDiscount: summary.prepaidDiscount,
          codeDiscount: summary.promoDiscount,
          payment: options?.paymentDetails ?? null,
        },
        shippingAddress,
        paymentMethod: isPrepaidMethod(paymentMethod) ? (options?.paymentMethod ?? "RAZORPAY") : "COD",
        shippingMethod: summary.shippingLabel,
        discountCode: promo?.code ?? null,
        customerNote: input.giftMessage || null,
        analyticsSessionId: input.analyticsSessionId ?? null,
        items: {
          create: items.map((item) => ({
            variantId: item.variantId,
            title: item.title,
            sku: item.sku,
            quantity: item.quantity,
            unitPrice: new Prisma.Decimal(item.unitPrice),
            total: new Prisma.Decimal(item.lineTotal),
            taxRate: new Prisma.Decimal(item.taxRate),
            tax: new Prisma.Decimal(item.tax),
            hsnCode: item.hsnCode,
          })),
        },
      },
      select: { id: true, number: true, userId: true, email: true, total: true, codAdvancePaid: true },
    })

    // Reserve stock now; fulfilment skips the decrement for STOREFRONT orders.
    for (const { line, quantity } of priced.merged.values()) {
      const updated = await tx.productVariant.updateMany({
        where: { id: line.variant!.id, inventoryQuantity: { gte: quantity } },
        data: { inventoryQuantity: { decrement: quantity } },
      })
      if (updated.count !== 1) {
        throw new CheckoutError(`${line.product!.title} just sold out. Please update your cart.`)
      }
    }

    if (promo) {
      await tx.discount.update({
        where: { id: promo.id },
        data: { usageCount: { increment: 1 } },
      })
    }

    if (customerUser) {
      const profile = await tx.user.findUnique({
        where: { id: customerUser.id },
        select: { phone: true, addresses: true },
      })
      const saved = Array.isArray(profile?.addresses) ? (profile!.addresses as Record<string, unknown>[]) : []
      const sameAddress = saved.some(
        (address) =>
          String(address.line1 ?? "").trim().toLowerCase() === input.address1.trim().toLowerCase() &&
          String(address.pincode ?? "").trim() === input.postalCode.trim(),
      )
      const addresses =
        input.saveAddress && !sameAddress
          ? [
              ...saved,
              {
                id: `addr_${Date.now().toString(36)}`,
                label: "Home",
                name: customerName,
                phone: input.phone,
                line1: input.address1,
                line2: input.address2 || "",
                city: input.city,
                state: input.state,
                pincode: input.postalCode,
                isDefault: saved.length === 0,
              },
            ]
          : null

      await tx.user.update({
        where: { id: customerUser.id },
        data: {
          ...(profile?.phone ? {} : { phone: input.phone }),
          ...(addresses ? { addresses: addresses as Prisma.InputJsonValue } : {}),
          ...(input.newsletter ? { emailMarketingSubscribed: true } : {}),
        },
      })
      if (user && user.id === customerUser.id) {
        await clearUserCart(tx, user.id)
      }
    }

    return order
  })

  if (input.analyticsSessionId) {
    await markRecordingConverted(input.analyticsSessionId, placed.id)
    try {
      await prisma.analyticsSession.update({
        where: { id: input.analyticsSessionId },
        data: {
          converted: true,
          orderId: placed.id,
          userId: placed.userId ?? undefined,
          lastSeenAt: new Date(),
          events: {
            create: {
              type: "PURCHASE",
              path: "/checkout",
              name: placed.id,
              payload: { orderNumber: placed.number, total: Number(placed.total) },
            },
          },
        },
      })
    } catch {
      // The session may not exist if tracking was blocked; the order still stands.
    }
  }

  return {
    id: placed.id,
    number: placed.number,
    userId: placed.userId,
    email: placed.email,
    total: Number(placed.total),
    codAdvancePaid: Number(placed.codAdvancePaid),
  }
}

/**
 * Validates stock, prices, promos, shipping and GST without placing an order.
 * Used for the checkout summary and to fix the amount before Razorpay payment.
 */
export async function calculateCheckoutSummary(input: CheckoutInput): Promise<CheckoutSummary> {
  const prisma = getPrisma()
  return prisma.$transaction(async (tx) => (await priceCheckout(tx, input, input.paymentMethod)).summary)
}
