import { type ExchangeSymbol, TradeResult } from "../lib";

export type MarketSide = `BUY` | `SELL`;

function decimal(value: unknown, positive = true): number {
  if (
    typeof value !== `string` ||
    !/^\d+(?:\.\d+)?$/.test(value) ||
    !Number.isFinite(Number(value)) ||
    (positive && Number(value) <= 0) ||
    (Number(value) === 0 && /[1-9]/.test(value))
  ) {
    throw new Error(`Invalid decimal in market receipt`);
  }
  return Number(value);
}

/** Binance FULL order response. An uncertain fill needs manual reconciliation. */
export function marketReceipt(
  order: any,
  symbol: ExchangeSymbol,
  side: MarketSide,
  amount: number,
  clientId: string,
): TradeResult {
  if (
    order?.status !== `FILLED` ||
    order.symbol !== String(symbol) ||
    order.side !== side ||
    order.type !== `MARKET` ||
    order.clientOrderId !== clientId ||
    !Array.isArray(order.fills) ||
    !order.fills.length
  ) {
    throw new Error(`Missing, partial or mismatched market receipt`);
  }

  const executed = decimal(order.executedQty);
  const quote = decimal(order.cummulativeQuoteQty);
  if (
    decimal(order.origQty) !== executed ||
    (side === `SELL` ? executed !== amount : quote > amount)
  ) {
    throw new Error(`Execution does not match the requested order`);
  }

  let quantity = 0;
  let value = 0;
  let baseFee = 0;
  let quoteFee = 0;
  let bnbFee = 0;
  for (const fill of order.fills) {
    const qty = decimal(fill?.qty);
    quantity += qty;
    value += qty * decimal(fill.price);
    const fee = decimal(fill.commission, false);
    switch (fill.commissionAsset) {
      case symbol.quantityAsset:
        baseFee += fee;
        break;
      case symbol.priceAsset:
        quoteFee += fee;
        break;
      case `BNB`:
        bnbFee += fee;
        break;
      default:
        throw new Error(`Unrecognized commission asset`);
    }
  }

  // Permit floating point summation noise only. Do not book a short fill.
  const tolerance = Number.EPSILON * (order.fills.length + 2);
  if (
    ![quantity, value, baseFee, quoteFee, bnbFee].every(Number.isFinite) ||
    Math.abs(quantity - executed) > tolerance * executed ||
    Math.abs(value - quote) > tolerance * quote ||
    quoteFee >= quote ||
    (side === `SELL` && baseFee > 0)
  ) {
    throw new Error(`Inconsistent market fills or fees`);
  }

  const result = new TradeResult(symbol);
  result.quantity = executed - baseFee;
  result.cost = side === `BUY` ? quote + quoteFee : quote - quoteFee;
  result.commission = bnbFee;
  if (
    result.quantity <= 0 ||
    result.cost <= 0 ||
    !Number.isFinite(result.cost) ||
    !Number.isFinite(result.avgPrice) ||
    result.avgPrice <= 0
  ) {
    throw new Error(`Invalid net market execution`);
  }
  result.fromExchange = true;
  return result;
}
