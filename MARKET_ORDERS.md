# Reconciling an uncertain market order

Before submitting a live market order, the script stores its client order ID,
symbol, side and requested amount in the `PendingMarketOrder` script property.
It sends the POST once. The broker response must identify that order and
include a complete, consistent set of fills. A partial response, malformed
fee, timeout or failure to save the resulting position or balance leaves the
marker in place. While it exists, the script blocks further live market
orders, including orders for other symbols. Dry runs use the simulation path.

## If trading pauses

1. Pause scheduled trading. Record the marker and the last saved portfolio
   and balances. Keep keys, secrets and private account information private.
2. Check the client order ID in the exchange's order and trade history.
   Reconcile the actual filled quantity, proceeds, commissions and remaining
   position with the saved memo and balances. For swaps check each leg
   separately. Do not retry an uncertain order.
3. Only after reconciling all changes and excluding an in-flight execution,
   the operator can clear that specific marker in Apps Script project settings.
   If the outcome is unknown, leave trading paused.

A rejected order, rounding difference or unusual commission can also require a
manual check. This guard cannot commit the broker order and local storage as
one atomic transaction. A successful response alone does not establish that
a deployment or a live account is safe.

## Offline verification

Run `npm test` followed by `npm run build`. The tests bundle the production
classes with esbuild, simulate the exchange and Apps Script services in memory,
and exercise malformed responses, persistence failures and successful trades.
They require no account or provider connection.
