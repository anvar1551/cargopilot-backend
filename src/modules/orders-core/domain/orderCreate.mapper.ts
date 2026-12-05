import { normalizeCreationReferences, assertCreationDtoReferencePlacement } from "./creation-reference-input";
import { assertCreationInputAuthority } from "./creation-authority";
import { z } from "zod";
import { locationCoordinates, completeCoordinatePair } from "./location-input";
import {
  PaymentProvider,
  PaymentType,
  PaidBy,
  PaidStatus,
  RecipientUnavailableAction,
} from "@prisma/client";
import {
  DEFAULT_SERVICE_TYPE,
  SERVICE_TYPES,
  type ServiceTypeValue,
  normalizeServiceTypeInput,
} from "./order.constants";
import { TARIFF_TRANSPORT_MODES } from "../../pricing-core/shared/validation";

const SUPPORTED_ORDER_CURRENCIES = ["UZS", "USD", "CNY"] as const;

/**
 * Helpers
 */

// ✅ No-NaN optional number (same idea as your frontend)
const optionalNumber = () =>
  z.preprocess((v) => {
    if (v === "" || v === null || v === undefined) return undefined;
    const num = Number(v);
    return Number.isNaN(num) ? undefined : num;
  }, z.number().optional());

// Accept ISO date strings or null/undefined (don’t explode)
const optionalIsoDateString = () =>
  z
    .preprocess((v) => {
      if (v === "" || v === null || v === undefined) return undefined;
      return v;
    }, z.string().datetime().optional())
    .optional()
    .nullable();

/**
 * Schemas
 */

export const addressSchema = z.object({
  country: z.string().optional().nullable(),
  city: z.string().optional().nullable(),
  neighborhood: z.string().optional().nullable(),
  street: z.string().optional().nullable(),
  ...locationCoordinates,
  addressLine1: z.string().optional().nullable(),
  addressLine2: z.string().optional().nullable(),
  building: z.string().optional().nullable(),
  apartment: z.string().optional().nullable(),
  floor: z.string().optional().nullable(),
  landmark: z.string().optional().nullable(),
  postalCode: z.string().optional().nullable(),
  addressType: z.enum(["RESIDENTIAL", "BUSINESS"]).optional().nullable(),
}).superRefine(completeCoordinatePair);

export const parcelInputSchema = z.object({
  weightKg: optionalNumber().refine((v) => v == null || v > 0, "Must be > 0"),
  lengthCm: optionalNumber().refine((v) => v == null || v > 0, "Must be > 0"),
  widthCm: optionalNumber().refine((v) => v == null || v > 0, "Must be > 0"),
  heightCm: optionalNumber().refine((v) => v == null || v > 0, "Must be > 0"),
});

export const createOrderPayloadSchema = z
  .object({
  creationVersion: z.union([z.literal(2), z.literal(3)]).optional(),
    // ✅ allow null/undefined until you actually have customer entity
    customerEntityId: z.string().uuid().optional().nullable(),

    // ✅ allow missing objects (prevents "expected object, received undefined")
    sender: z
      .object({
        name: z.string().optional().nullable(),
        phone: z.string().optional().nullable(),
        phone2: z.string().optional().nullable(),
        phone3: z.string().optional().nullable(),
      })
      .optional()
      .nullable(),

    receiver: z
      .object({
        name: z.string().optional().nullable(),
        phone: z.string().optional().nullable(),
        phone2: z.string().optional().nullable(),
        phone3: z.string().optional().nullable(),
      })
      .optional()
      .nullable(),

    addresses: z.object({
      senderAddressId: z.string().uuid().optional().nullable(),
      receiverAddressId: z.string().uuid().optional().nullable(),

      senderAddress: addressSchema.optional().nullable(),
      receiverAddress: addressSchema.optional().nullable(),

      // ✅ decide business rule here:
      // if you want required:
      pickupAddress: z.string().min(3, "Pickup address is required"),
      dropoffAddress: z.string().min(3, "Dropoff address is required"),
      // if you want optional, switch to .optional()
      destinationCity: z.string().optional().nullable(),

      savePickupToAddressBook: z.boolean().optional().default(false),
      saveDropoffToAddressBook: z.boolean().optional().default(false),
    }),

    shipment: z.object({
      serviceType: z
        .string()
        .optional()
        .nullable()
        .transform((value) => normalizeServiceTypeInput(value))
        .pipe(z.enum(SERVICE_TYPES))
        .default(DEFAULT_SERVICE_TYPE),

      weightKg: optionalNumber().refine(
        (v) => v == null || v > 0,
        "Weight must be > 0",
      ),

      // ✅ critical: stable boolean flag
      codEnabled: z.boolean().default(false),

      codAmount: optionalNumber().refine(
        (v) => v == null || v > 0,
        "COD amount must be > 0",
      ),

      currency: z.string().optional().nullable(),

      parcels: z.array(parcelInputSchema).min(1).max(100).optional().nullable(),

      pieceTotal: optionalNumber().refine((v) => v == null || (Number.isInteger(v) && v >= 1 && v <= 100), "Parcel count must be an integer from 1 to 100").refine(
        (v) => v == null || v > 0,
        "pieceTotal must be > 0",
      ),

      fragile: z.boolean().optional(),
      dangerousGoods: z.boolean().optional(),
      shipmentInsurance: z.boolean().optional(),

      itemValue: optionalNumber().refine(
        (v) => v == null || v >= 0,
        "itemValue must be >= 0",
      ),

      transportMode: z
        .string()
        .optional()
        .nullable()
        .transform((value) => String(value || "").trim().toUpperCase() || "ROAD")
        .pipe(z.enum(TARIFF_TRANSPORT_MODES))
        .default("ROAD"),
    }),

    payment: z
      .object({
        paymentType: z
          .enum(["CASH", "CARD", "COD", "TRANSFER", "OTHER"])
          .optional()
          .nullable(),
        provider: z
          .enum(["CLICK", "PAYME", "UZUM", "STRIPE"])
          .optional()
          .nullable(),
        idempotencyKey: z.string().trim().min(8).max(128).optional().nullable(),

        deliveryChargePaidBy: z
          .enum(["SENDER", "RECIPIENT", "COMPANY"])
          .optional()
          .nullable(),

        codPaidStatus: z
          .enum(["NOT_PAID", "PAID", "PARTIAL"])
          .optional()
          .nullable(),

        // allow 0 or undefined based on your rule; here: optional
        serviceCharge: optionalNumber(),

        serviceChargePaidStatus: z
          .enum(["NOT_PAID", "PAID", "PARTIAL"])
          .optional()
          .nullable(),

        ifRecipientNotAvailable: z
          .enum([
            "DO_NOT_DELIVER",
            "LEAVE_AT_DOOR",
            "LEAVE_WITH_CONCIERGE",
            "CALL_SENDER",
            "RESCHEDULE",
            "RETURN_TO_SENDER",
          ])
          .optional()
          .nullable(),
      })
      .optional()
      .nullable(),

    schedule: z
      .object({
        plannedPickupAt: optionalIsoDateString(),
        plannedDeliveryAt: optionalIsoDateString(),
        promiseDate: optionalIsoDateString(),
      })
      .optional()
      .nullable(),

    reference: z
      .object({
        referenceId: z.string().optional().nullable(),
        shelfId: z.string().optional().nullable(),
        promoCode: z.string().optional().nullable(),
        // ✅ calls can be 0
        numberOfCalls: optionalNumber().refine(v => v == null || (Number.isInteger(v) && v >= 0), "Call count must be a nonnegative integer"),
      })
      .optional()
      .nullable(),

    note: z.string().max(2048).optional().nullable(),

    // Stripe: optional
    amount: optionalNumber().refine(
      (v) => v == null || v > 0,
      "Amount must be > 0",
    ),
  })
  .superRefine((v, ctx) => {
    if (v.shipment.parcels && v.shipment.pieceTotal != null && v.shipment.parcels.length !== v.shipment.pieceTotal) ctx.addIssue({ code: "custom", path: ["shipment", "parcels"], message: "Provide exactly one parcel row per parcel" });
    const start = v.schedule?.plannedPickupAt;
    for (const key of ["plannedDeliveryAt", "promiseDate"] as const) {
      const end = v.schedule?.[key];
      if (start && end && Date.parse(end) < Date.parse(start)) ctx.addIssue({ code: "custom", path: ["schedule", key], message: "Must be on or after planned pickup" });
    }
    // ✅ COD validation gate (only when enabled)
    const codEnabled = v.shipment?.codEnabled ?? false;

    if (codEnabled) {
      const amount = v.shipment?.codAmount;
      if (amount == null || amount <= 0) {
        ctx.addIssue({
          code: "custom",
          path: ["shipment", "codAmount"],
          message: "COD amount must be > 0",
        });
      }

      const cur = v.shipment?.currency;
      if (!cur || cur.trim().length < 2) {
        ctx.addIssue({
          code: "custom",
          path: ["shipment", "currency"],
          message: "Currency is required for COD",
        });
      } else if (!SUPPORTED_ORDER_CURRENCIES.includes(cur.trim().toUpperCase() as (typeof SUPPORTED_ORDER_CURRENCIES)[number])) {
        ctx.addIssue({
          code: "custom",
          path: ["shipment", "currency"],
          message: `Currency must be one of: ${SUPPORTED_ORDER_CURRENCIES.join(", ")}`,
        });
      }
    }

    const anyCurrency = v.shipment?.currency;
    if (
      anyCurrency &&
      !SUPPORTED_ORDER_CURRENCIES.includes(anyCurrency.trim().toUpperCase() as (typeof SUPPORTED_ORDER_CURRENCIES)[number])
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["shipment", "currency"],
        message: `Currency must be one of: ${SUPPORTED_ORDER_CURRENCIES.join(", ")}`,
      });
    }
  });

export type CreateOrderPayloadDto = z.infer<typeof createOrderPayloadSchema>;

/**
 * Repo payload (same as yours)
 */
export type CreateOrderRepoPayload = {
  creationVersion?: 2 | 3;
  note?: string | null;
  pickupAddress: string;
  dropoffAddress: string;
  destinationCity?: string | null;
  pickupLat?: number | null;
  pickupLng?: number | null;
  dropoffLat?: number | null;
  dropoffLng?: number | null;
  savePickupToAddressBook?: boolean;
  saveDropoffToAddressBook?: boolean;
  senderAddressSnapshot?: any | null;
  receiverAddressSnapshot?: any | null;

  senderName?: string | null;
  senderPhone?: string | null;
  senderPhone2?: string | null;
  senderPhone3?: string | null;
  receiverName?: string | null;
  receiverPhone?: string | null;
  receiverPhone2?: string | null;
  receiverPhone3?: string | null;

  senderAddress?: string | null;
  receiverAddress?: string | null;

  customerEntityId?: string | null;
  senderAddressId?: string | null;
  receiverAddressId?: string | null;

  serviceType?: ServiceTypeValue | null;
  transportMode?: string | null;
  weightKg?: number | null;
  codAmount?: number | null;
  currency?: string | null;

  paymentType?: PaymentType | null;
  paymentProvider?: PaymentProvider | null;
  paymentIntentIdempotencyKey?: string | null;
  deliveryChargePaidBy?: PaidBy | null;
  ifRecipientNotAvailable?: RecipientUnavailableAction | null;

  codPaidStatus?: PaidStatus | null;
  serviceCharge?: number | null;
  serviceChargePaidStatus?: PaidStatus | null;
  itemValue?: number | null;

  plannedPickupAt?: Date | string | null;
  plannedDeliveryAt?: Date | string | null;
  promiseDate?: Date | string | null;

  referenceId?: string | null;
  shelfId?: string | null;
  promoCode?: string | null;
  numberOfCalls?: number | null;

  fragile?: boolean;
  dangerousGoods?: boolean;
  shipmentInsurance?: boolean;

  pieceTotal?: number | null;
  parcels?: Array<{
    weightKg?: number | null;
    lengthCm?: number | null;
    widthCm?: number | null;
    heightCm?: number | null;
  }> | null;

  amount?: number | undefined;
};

export async function mapCreateOrderDtoToRepoPayload(
  raw: unknown,
): Promise<CreateOrderRepoPayload> {
  assertCreationInputAuthority(raw);
  assertCreationDtoReferencePlacement(raw);
  const dto = createOrderPayloadSchema.parse(raw);

  const references = normalizeCreationReferences({ customerEntityId: dto.customerEntityId, senderAddressId: dto.addresses.senderAddressId, receiverAddressId: dto.addresses.receiverAddressId });
  const { senderAddressId, receiverAddressId } = references;

  const pickupAddress = dto.addresses.pickupAddress;
  const dropoffAddress = dto.addresses.dropoffAddress;
  const destinationCity =
    dto.addresses.destinationCity ?? dto.addresses.receiverAddress?.city ?? null;
  // Pure input mapping. Authorized saved-address pins are resolved under the
  // creation transaction's reference locks; explicit input pins take precedence.
  const pickupLat = dto.addresses.senderAddress?.latitude ?? null;
  const pickupLng = dto.addresses.senderAddress?.longitude ?? null;
  const dropoffLat = dto.addresses.receiverAddress?.latitude ?? null;
  const dropoffLng = dto.addresses.receiverAddress?.longitude ?? null;

  return {
    ...(dto.creationVersion === 2 || dto.creationVersion === 3 ? { creationVersion: dto.creationVersion, note: dto.note ?? null } : {}),
    pickupAddress,
    dropoffAddress,
    destinationCity,
    pickupLat,
    pickupLng,
    dropoffLat,
    dropoffLng,

    savePickupToAddressBook: dto.addresses.savePickupToAddressBook ?? false,
    saveDropoffToAddressBook: dto.addresses.saveDropoffToAddressBook ?? false,
    senderAddressSnapshot: dto.addresses.senderAddress ?? null,
    receiverAddressSnapshot: dto.addresses.receiverAddress ?? null,

    senderName: dto.sender?.name ?? null,
    senderPhone: dto.sender?.phone ?? null,
    senderPhone2: dto.sender?.phone2 ?? null,
    senderPhone3: dto.sender?.phone3 ?? null,
    receiverName: dto.receiver?.name ?? null,
    receiverPhone: dto.receiver?.phone ?? null,
    receiverPhone2: dto.receiver?.phone2 ?? null,
    receiverPhone3: dto.receiver?.phone3 ?? null,

    senderAddress: null,
    receiverAddress: null,

    customerEntityId: references.customerEntityId ?? null,
    senderAddressId,
    receiverAddressId,

    serviceType: dto.shipment?.serviceType ?? DEFAULT_SERVICE_TYPE,
    transportMode: dto.shipment?.transportMode?.trim().toUpperCase() ?? "ROAD",
    weightKg: dto.shipment?.weightKg ?? null,

    codAmount: dto.shipment?.codEnabled
      ? (dto.shipment?.codAmount ?? null)
      : null,
    currency: dto.shipment?.currency?.trim().toUpperCase() ?? null,

    pieceTotal: dto.shipment?.pieceTotal ?? null,
    parcels: dto.shipment?.parcels ?? null,

    fragile: dto.shipment?.fragile ?? false,
    dangerousGoods: dto.shipment?.dangerousGoods ?? false,
    shipmentInsurance: dto.shipment?.shipmentInsurance ?? false,
    itemValue: dto.shipment?.itemValue ?? null,

    paymentType: (dto.payment?.paymentType as PaymentType) ?? PaymentType.CASH,
    paymentProvider: (dto.payment?.provider as PaymentProvider) ?? null,
    paymentIntentIdempotencyKey: dto.payment?.idempotencyKey?.trim() ?? null,
    deliveryChargePaidBy:
      (dto.payment?.deliveryChargePaidBy as PaidBy) ?? PaidBy.SENDER,
    ifRecipientNotAvailable:
      (dto.payment?.ifRecipientNotAvailable as RecipientUnavailableAction) ??
      RecipientUnavailableAction.CALL_SENDER,

    codPaidStatus: PaidStatus.NOT_PAID,
    serviceCharge: null,
    serviceChargePaidStatus: PaidStatus.NOT_PAID,

    plannedPickupAt: dto.schedule?.plannedPickupAt ?? null,
    plannedDeliveryAt: dto.schedule?.plannedDeliveryAt ?? null,
    promiseDate: dto.schedule?.promiseDate ?? null,

    referenceId: dto.reference?.referenceId ?? null,
    shelfId: dto.reference?.shelfId ?? null,
    promoCode: dto.reference?.promoCode ?? null,
    numberOfCalls: dto.reference?.numberOfCalls ?? null,

    amount: undefined,
  };
}
