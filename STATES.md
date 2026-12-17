# Booking state transitions

The database stores booking states in `bookings.state`, hold lifecycle separately in `holds.status`, and charge/refund lifecycle in `payments.status` and `refunds.status`. State changes below are committed under InnoDB transactions with the booking row locked first (and related payment/hold rows locked consistently). External provider calls happen outside the transaction and are reconciled by idempotency keys.

| From state | Event | To state | Database side effects | Failure handling |
| --- | --- | --- | --- | --- |
| (none) | Hold succeeds while a seat remains | `HELD` | Lock offer row; decrement exactly one seat; insert booking + immutable price/rule snapshot + active 20-minute hold + hashed 24-hour customer token | If no offer, 404; if no seat, 409; transaction rollback leaves inventory unchanged |
| `HELD` | Payment request accepted | `PAYMENT_PENDING` | Insert unique partner/idempotency record and one pending payment; preserve hold; return the persisted 202 result | Repeated same key/body returns original result; different body returns 409; expired/non-active hold rejected |
| `HELD` | Customer cancels before payment | `CANCELLED` | Lock booking/hold; set cancel flag; mark active hold released; restore seat once | Repeated cancellation returns current state; customer token mismatch is indistinguishable from missing booking (404) |
| `HELD` | Hold expires | `EXPIRED` | Mark hold expired and record release timestamp; increment offer seat once | Expiry worker and request-time expiry use active-status guard and transaction lock, so repeated runs do not double-release |
| `PAYMENT_PENDING` | PSP reports successful payment before hold expiry and before cancellation | `PAID_PENDING_ISSUANCE` | Mark payment succeeded with unique webhook event; change hold from `ACTIVE` to `CONSUMED` without restoring its seat; create/advance durable issuance attempt during issuer work | Consumed holds are excluded from expiry cleanup; duplicate webhook is a no-op; ticket issuance uses `airline:<booking-id>` key |
| `PAYMENT_PENDING` | PSP reports failed payment | `PAYMENT_FAILED` | Mark payment failed; mark active hold released; restore the seat once | Duplicate failure event is a no-op; a later retry requires a new hold |
| `PAYMENT_PENDING` | Customer cancellation wins the transaction race | `CANCELLED` | Mark cancellation requested; release active hold once; do not assume payment has settled | If a success webhook later wins, it sees the cancel flag and moves to refund; no ticket is issued |
| `PAYMENT_PENDING` | Hold expires before provider success | `EXPIRED` | Expiry releases seat once; payment remains pending until provider callback | If success later arrives, callback is treated as late and moves to refund, never issuance |
| `EXPIRED` or `CANCELLED` | A successful PSP payment arrives late | `REFUND_PENDING` then `REFUNDED` | Set payment succeeded; insert one refund per payment for at most collected amount; call stub refund idempotently; mark refund and booking complete | No airline issuance; failed/incomplete refund remains pending for worker retry; duplicate webhook reuses the same refund |
| `PAID_PENDING_ISSUANCE` | Airline returns a PNR | `TICKETED` | Upsert issuance attempt as succeeded; save unique PNR and clear retry state | Repeat with same idempotency key returns same PNR and does not create another ticket |
| `PAID_PENDING_ISSUANCE` | Airline times out or fails transiently | `ISSUANCE_PENDING` | Increment attempt count, store error and next-attempt time; payment remains settled | Worker retries same airline idempotency key; eventual success stores original PNR |
| `ISSUANCE_PENDING` | Retry succeeds | `TICKETED` | Save PNR and mark issuance attempt succeeded | If external success preceded a timeout, retry retrieves the original result using same key |
| `PAID_PENDING_ISSUANCE`, `ISSUANCE_PENDING`, or `TICKETED` | Customer cancels on refundable fare | `REFUND_PENDING` then `REFUNDED` | Snapshot rules determine fee; compute integer-paisa refund `max(0, collected - min(collected, fee))`; insert unique refund record | Non-refundable rule yields zero; refund is capped by collected amount; duplicate cancel/webhook does not create a second refund |
| `PAID_PENDING_ISSUANCE`, `ISSUANCE_PENDING`, or `TICKETED` | Customer cancels on non-refundable fare | `CANCELLED` | Set cancellation flag; no refund row for zero amount | If issuance is already in flight, completion detects cancellation and does not overwrite the cancelled/refund state; airline void is not modeled |
| `REFUND_PENDING` | Refund provider accepts/retry completes | `REFUNDED` | Mark refund succeeded and booking refunded in a transaction | Pending refund worker retries with payment-scoped idempotency; duplicate provider response is safe |
| Any terminal state | Duplicate PSP event or repeated cancel | Unchanged | No additional seat release, payment, refund or ticket row | Return duplicate/current-state response; customer access still requires the booking's unexpired token |

## Required failure scenarios

1. **Two customers race for the last seat:** the offer row is locked before checking/decrementing inventory. Exactly one transaction can decrement the last seat; the other receives 409.
2. **Replayed payment key:** a unique `(partner_id, idempotency_key)` row stores the request hash and original response. Same request returns that response; a changed body gets 409.
3. **Airline timeout then retry:** the booking remains `ISSUANCE_PENDING`; the worker reuses one stable airline idempotency key. A stubbed in-flight/successful issuance yields the original PNR on retry.
4. **Payment after hold expiry:** expiration releases the seat once. The success webhook checks state and expiry under lock, persists a full refund and never invokes ticket issuance.
5. **Cancellation during pending payment:** cancellation serializes on the booking row, marks cancellation and releases the hold. A later successful payment is refunded and not ticketed.
6. **Expired hold seat release:** hold status transition from `ACTIVE` is guarded and performed once; repeat expiry runs cannot increment inventory again.
7. **Duplicate payment webhook:** payment status/event uniqueness and booking locking prevent multiple ticket or refund actions.
8. **Concurrent cancellation/webhook:** both lock booking first; payment/hold changes follow. Whichever transaction commits first determines the next legal transition; late success after cancellation is refunded.
9. **Refund safety:** non-refundable fares return zero; cancellation fees cannot exceed the collected amount; one refund row per payment prevents duplicate refund records.

The airline's actual cancellation/void contract and jurisdiction-specific legal requirements are outside this synthetic state model.
