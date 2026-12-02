# Idempotency and API Design Across Services

A customer taps Pay for order `42`. The card provider accepts the charge, but the phone loses its connection before it sees the receipt. The phone knows only that it did not get an answer.

The phone sends the request again. The payments service treats it as a new instruction and charges the card twice. Each charge was valid on its own. The service had no way to recognize that both requests came from the same tap.

Now the phone saves an *idempotency key*, a value it creates once for that tap and sends with every retry. The service recognizes the second request. It returns the first result if it knows it, or tells the phone that the outcome is still unknown.

A second phone can still tap Pay with a different key. The service needs two rules: one to recognize the same attempt, and one to decide whether the order may be charged by another attempt.

**An operation is idempotent when repeating the same request has the same intended effect as performing it once.**

## Design the Retry Contract

`POST /api/payments` starts an attempt. Its `Idempotency-Key` header carries a client-generated value of 1 to 80 visible ASCII characters, with no spaces. A *tenant* is the account the caller acts for. The service gets that identity from verified authentication and scopes the key to the tenant and endpoint. It authorizes the order and amount against trusted data before claiming the key.

The request carries an order UUID and a positive integer amount in cents; this example supports only USD. A *fingerprint* is a hash of those inputs in a defined representation. Hashing parsed values rather than raw JSON lets a retry change whitespace or field order without changing the charge. A payment UUID, assigned by the service, identifies the attempt even before the result is known.

| Situation | Response and client action |
|---|---|
| Confirmed charge or decline | `201 CHARGED` or `422 DECLINED`. Save either result. After a decline, a corrected attempt uses a new key. |
| Matching key, outcome unknown | `409 PAYMENT_PENDING` with `Retry-After` and the payment ID. Poll or retry the original request within budget. |
| Same key, different inputs, while the key is pending or its saved decision is replayable | `409 KEY_MISMATCH`. Do not overwrite the original or retry the mismatch. For an expired correlation-only key, return `409 REPLAY_EXPIRED` instead of verifying the old fingerprint. |
| Different key, order already has an unresolved or charged attempt | `409 ORDER_HAS_PAYMENT` with that attempt’s ID. Save the conflict for the losing key. |
| Invalid request or unauthorized caller | `400`, `401`, or `403`. Reject before reserving the key. |
| Service unavailable or no response | A `5xx` or a transport failure is not a saved payment result. Retry only with the original key and inputs, within budget. |

The *replay window* is the period during which the service promises to return the saved decision for a final key: at least 24 hours after that decision commits. A replay preserves the status, application code, and payment ID, not every response byte or header. `GET /api/payments/{paymentId}` instead returns the attempt’s current state, scoped to the authenticated tenant.

What if every POST response was lost and the client never learned the payment ID? Before sending the first request, it saves the order ID, key, inputs, and first-send time together. Limit automatic POST retries to the caller’s retry budget and, in any case, to less than 24 hours from that first send. The client does not need to know when the decision committed. Once it stops retrying, it can call `GET /api/orders/{orderId}/payment-attempts/resolve` with the original `Idempotency-Key`. This read works before and after reply expiry. It looks up the original POST’s tenant, endpoint, key, and order, and returns the exact payment ID and whether the key created the attempt or was refused in favor of it. It never reserves a key or starts a charge.

Give that lookup its own published retention period, longer than the replay window. Keep the key reserved throughout that period; if its saved response has been purged, POST returns `409 REPLAY_EXPIRED` with the same ID instead of treating the key as new. If the correlation record is also gone, the exact match may be unrecoverable. Several historical declines can have identical amounts. Do not guess from the latest attempt, and do not use an expired retry as permission to start another charge.

```mermaid
flowchart TD
    A["Client needs the original result"] --> B{"POST retry budget and first-send cutoff allow retry?"}
    B -->|Yes| C["Repeat original POST"]
    B -->|No| D["Resolve by order and original key"]
    C -->|Result includes payment ID| F["Use POST decision or read the referenced payment"]
    C -->|No response or retryable failure without an ID| B
    C -->|Definitive rejection without an ID| I["Stop and handle the rejection"]
    D --> E{"Correlation found?"}
    E -->|Yes| H["Read the exact payment"]
    E -->|No| G["Escalate without charging"]
```
1. The client checks its own retry budget and first-send cutoff, not the unknown decision commit time.
2. If another POST is allowed, it sends the same key and inputs. On `PAYMENT_PENDING`, `ORDER_HAS_PAYMENT`, or `REPLAY_EXPIRED`, it can use the returned ID to read the referenced attempt.
3. Stop on a definitive rejection such as `KEY_MISMATCH`. If retries end with the original outcome still unknown and no ID, the resolve endpoint can identify the exact attempt without making a write.
4. If resolution finds no correlation, escalate rather than guessing or initiating another charge.

**Key points**
- The request key recognizes a retry; the order rule decides whether another attempt may charge.
- A status read is not a replay. It reports what the referenced attempt looks like now.
- Keep exact key-to-attempt correlation longer than the saved POST response.

## Claim the Key and the Order

PostgreSQL enforces both rules. The request table’s primary key makes one row authoritative for a scoped key. A *partial unique index* enforces uniqueness on only some rows: for one tenant and order, at most one attempt may be unresolved or charged. A decline remains in history but releases the order slot.

```sql
CREATE TABLE payment_attempt (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL,
    order_id uuid NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents > 0),
    state text NOT NULL CHECK (state IN ('UNRESOLVED', 'CHARGED', 'DECLINED')),
    next_check_at timestamptz NOT NULL DEFAULT now(),
    submission_count integer NOT NULL DEFAULT 0
        CHECK (submission_count BETWEEN 0 AND 3),
    first_reserved_at timestamptz,
    provider_charge_id text,
    CHECK ((state = 'CHARGED') = (provider_charge_id IS NOT NULL))
);

CREATE UNIQUE INDEX one_payment_slot ON payment_attempt (tenant_id, order_id)
    WHERE state IN ('UNRESOLVED', 'CHARGED');

CREATE TABLE payment_request (
    tenant_id uuid NOT NULL,
    endpoint text NOT NULL,
    idem_key varchar(80) NOT NULL,
    order_id uuid NOT NULL,
    fingerprint_version smallint NOT NULL,
    fingerprint char(64) NOT NULL,
    payment_id uuid NOT NULL REFERENCES payment_attempt (id)
        DEFERRABLE INITIALLY DEFERRED,
    owns_attempt boolean NOT NULL,
    decided_at timestamptz,
    status integer,
    code text,
    PRIMARY KEY (tenant_id, endpoint, idem_key),
    CHECK ((status IS NULL) = (code IS NULL))
);

CREATE TABLE payment_outbox (
    payment_id uuid PRIMARY KEY REFERENCES payment_attempt (id),
    event_type text NOT NULL
);
```

The claim runs in a short transaction. Reserve the key first with a proposed payment UUID and `owns_attempt = true`. The foreign key is *deferred*: PostgreSQL waits until commit to check that the UUID points to an attempt. If the key insert loses, read the existing request row. For a final correlation-only row, return `REPLAY_EXPIRED` with its recorded payment ID without verifying the old fingerprint. For a pending or replayable row, compare using that row’s fingerprint version. A match returns pending or the saved outcome; a mismatch returns `KEY_MISMATCH` without modifying the row.

If the key insert wins, try to insert the attempt. If another key holds the order slot, update this request with the winner’s UUID, `owns_attempt = false`, and a final `ORDER_HAS_PAYMENT` decision. If the winner declines between the insert and the read, repeat the order check a bounded number of times. If contention persists, roll back the claim and return `503`. A proposed UUID must never escape a failed claim.

```sql
-- Wrong: two sessions can both see no owner and then both charge.
SELECT id FROM payment_attempt
WHERE tenant_id = :tenant AND order_id = :order_id
  AND state IN ('UNRESOLVED', 'CHARGED');

-- Right: only a committed insertion owns the slot.
INSERT INTO payment_attempt (id, tenant_id, order_id, amount_cents, state)
VALUES (:id, :tenant, :order_id, :cents, 'UNRESOLVED')
ON CONFLICT (tenant_id, order_id)
    WHERE state IN ('UNRESOLVED', 'CHARGED') DO NOTHING;
```

The lookup shown here is a JDBC statement with named parameters. Bind the endpoint as `POST /api/payments`, not the URL of the GET. Use the same tenant scope on the status endpoint, and return not found when the caller cannot see the record. The correlation query still works after `status` and `code` have been cleared.

```sql
SELECT request.payment_id, request.owns_attempt, attempt.state
FROM payment_request AS request
JOIN payment_attempt AS attempt ON attempt.id = request.payment_id
WHERE request.tenant_id = :tenant
  AND request.endpoint = :endpoint
  AND request.idem_key = :key
  AND request.order_id = :order_id
  AND attempt.tenant_id = :tenant
  AND attempt.order_id = :order_id;
```

```mermaid
flowchart TD
    A["K1 and K2 target order 42"] --> B["K1 first commits ownership of the slot"]
    B --> C{"Whom does K2's follow-up read see?"}
    C -->|K1| H["K2 saves a conflict pointing to K1"]
    C -->|Another holder| I["K2 saves a conflict pointing to that holder"]
    C -->|No holder| J["K2 retries the guarded insert within the claim budget"]
    B --> D{"Outcome for K1"}
    D -->|Unknown or charged| E["Keep order slot"]
    D -->|Declined| F["Release slot at commit"]
    F --> G["An undecided or new key may compete"]
```
1. K1 and K2 can reserve separate keys, but only one qualifying attempt can hold the order slot at a time.
2. If K2’s insert skips, it saves a conflict pointing to the holder its follow-up read sees. If that read finds no holder, it retries the guarded insert within the claim budget.
3. An unknown outcome or confirmed charge keeps K1’s slot occupied; a confirmed decline releases it at commit.
4. After release, an undecided key such as K2, or a new key such as K3, may compete. A key that already saved a final decision does not compete again.

**Key points**
- Reserve the scoped key and establish the order owner in one transaction.
- Record what happened to a losing key; do not make its retry compete again.
- Only an authoritative decline releases this order slot.

## Under the Hood

```mermaid
sequenceDiagram
    participant C as Client
    participant W as MVC
    participant S as Payments
    participant D as PostgreSQL
    participant P as Provider
    C->>W: POST key and inputs
    W->>S: Validate and claim
    S->>D: Reserve key and order
    D-->>S: Commit unresolved attempt
    S->>D: Reserve provider submission
    D-->>S: Commit submission permit
    S->>P: Submit with attempt UUID
    P-->>S: Confirm charge
    S->>D: Save verdict reply and event
    D-->>S: Commit completion
    S-->>W: Return 201 and payment ID
    W--xC: Response lost
    C->>W: Repeat original POST
    W->>S: Claim same scoped key
    S->>D: Skip insert then read
    D-->>S: Return saved decision
    S-->>W: Return replayed 201
    W-->>C: Send same payment ID
```
1. `Client` sends the key and inputs to `MVC`. `Payments` validates and authorizes them before trying to claim anything.
2. `Payments` reserves the key and order in `PostgreSQL`. The commit makes the unresolved attempt durable.
3. `Payments` reserves a submission in `PostgreSQL`. The commit counts that send against the budget even if the process crashes before sending it.
4. `Payments` submits to `Provider` with the attempt UUID. The provider confirms the charge. No database transaction stays open during the call.
5. `Payments` saves the verdict, reply, and event in `PostgreSQL`. The commit makes them visible together.
6. `Payments` returns `201` and the payment ID to `MVC`. The response to `Client` is lost, but the database commits stand.
7. `Client` repeats the original POST. `MVC` invokes `Payments`, whose same-key insert skips; a separate read gets the stored decision from `PostgreSQL`.
8. `Payments` returns the replayed `201` to `MVC`, which sends the same ID to `Client`. This path never calls `Provider`.

At startup, `RequestMappingHandlerMapping` registers controller routes. At request time, a servlet request thread enters `DispatcherServlet`. It finds the handler and delegates invocation to `RequestMappingHandlerAdapter`. `RequestHeaderMethodArgumentResolver` resolves the header and `RequestResponseBodyMethodProcessor` reads the JSON body through a message converter. After the controller returns a `ResponseEntity`, MVC writes the HTTP response. The completion must commit before that write because a socket failure then cannot undo the charge.

In a JDBC-only application, use the Boot Web MVC and JDBC starters and the PostgreSQL JDBC driver. `TransactionTemplate.execute` calls the `PlatformTransactionManager`. With `JdbcTransactionManager`, a JDBC connection is bound to the request thread for the transaction. `JdbcClient` executes SQL on that connection; there is no deferred ORM flush. The template commits before returning from an owned transaction and releases the connection during cleanup. Call these transactions without an enclosing transaction: default propagation joins an existing transaction, and returning from the template would then not mean that the claim had committed.

PostgreSQL uses the primary-key and partial unique indexes to arbitrate concurrent inserts. An insert can wait on a competing transaction even if a normal read cannot see its uncommitted row. If the competitor commits and still conflicts, `ON CONFLICT DO NOTHING` reports zero rows; if it rolls back, the waiter can insert. At `READ COMMITTED`, PostgreSQL takes a fresh snapshot for the following SELECT, letting it see a winner the insert’s snapshot could not see. A plain insert that raises a constraint violation instead leaves the transaction failed until rollback or rollback to a savepoint. Catching the Java exception alone does not repair it.

To complete an attempt, update it with `WHERE id = :id AND state = 'UNRESOLVED'`. The update locks the row. The writer that changes it to a terminal state also saves the owning request’s decision and inserts the *outbox* row, a durable instruction for a separate publisher. All three writes share one local commit. A second worker that updates zero rows verifies the terminal verdict and, for a charge, the provider’s charge ID. A disagreement is an incident, not a successful duplicate.

### See It Yourself

In one SQL session, begin a transaction and insert an attempt without committing. In a second, run the guarded insert with another attempt UUID for the same tenant and order. Use a third session to inspect the wait, then commit the first. The second insert affects zero rows if the winner still holds the slot. Try a different order to see why that request need not wait on this index entry.

```sql
SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers
FROM pg_stat_activity
WHERE datname = current_database() AND pid <> pg_backend_pid();
```

Set `org.springframework.jdbc.core.JdbcTemplate` and `org.springframework.jdbc.support.JdbcTransactionManager` to `DEBUG` in a scratch environment to follow statements and transaction boundaries. Keep raw keys and payment data out of production logs.

**Key points**
- The claim commits before the provider call; the decision commits before the response write.
- An index can see a uniqueness conflict that a normal read cannot yet see.
- The terminal attempt, saved decision, and outbox row commit or roll back together.

## Recover Without Guessing

An `UNRESOLVED` row can mean that nobody sent the charge, that the provider is still processing it, or that the provider charged the card before local completion failed. A *reconciler* is a background job that looks for an authoritative result using the original payment UUID. An empty lookup is not evidence that no charge happened. A final decline must mean that this attempt cannot later settle.

Permit resubmission only if the provider contract guarantees deduplication for the same UUID and inputs throughout the time a repeat can reach it. For example, suppose the provider guarantees at least 24 hours from first acceptance and enforces a fixed acceptance deadline on every submission, including any delayed one. This integration can choose a ten-minute acceptance deadline from its first local reservation and at most three reservations in total. Those numbers are local policy, not a claim about provider defaults. If you cannot enforce or otherwise establish the arrival bound, disable automatic resubmission for that integration. A client-side HTTP timeout does not prove a delayed request cannot reach the provider.

```sql
-- Every sender, including the initial request thread, reserves before sending.
UPDATE payment_attempt
SET submission_count = submission_count + 1,
    first_reserved_at = coalesce(first_reserved_at, statement_timestamp())
WHERE id = :id
  AND state = 'UNRESOLVED'
  AND submission_count < 3
  AND (first_reserved_at IS NULL
       OR statement_timestamp() < first_reserved_at + interval '10 minutes')
RETURNING id, amount_cents,
          first_reserved_at + interval '10 minutes' AS accept_until;
```

The submission permit is the returned UUID, amount, and deadline. Commit the reservation before using it. Send at most once per permit, with transport retries disabled, and pass the same fixed acceptance deadline on every send for that attempt. A crash after reservation consumes a permit without necessarily sending anything. That costs availability but keeps the send budget valid across processes. If you change the window later, persist the chosen deadline instead of recomputing it under new policy.

The worker leases a small batch of due rows: select them with `FOR UPDATE SKIP LOCKED`, move their `next_check_at` forward, and commit before calling the provider. A *lease* is a temporary reservation, not proof that only one worker can ever act. A paused worker may resume after the lease expires. The submission budget, provider deduplication and deadline, and conditional completion write still have to hold.

```mermaid
flowchart TD
    A["Due unresolved attempt"] --> B["Look up original UUID"]
    B -->|Final verdict| C["Commit outcome"]
    B -->|Unknown| D{"Safe send and permit available?"}
    D -->|Yes| E["Submit with UUID and deadline"]
    E -->|Final verdict| C
    E -->|Unknown| F["Schedule another lookup"]
    D -->|No| G["Lookup only and flag for review"]
```
1. `Due unresolved attempt` enters `Look up original UUID`. The worker checks the same provider operation, not a new payment.
2. A final result leads to `Commit outcome`, including when the original sender crashed after the charge.
3. An unknown result leads to `Safe send and permit available?`. The provider guarantee and the database’s age and count checks must both allow the send.
4. If allowed, `Submit with UUID and deadline` keeps provider identity fixed. A final result commits; otherwise `Schedule another lookup` leaves the attempt unresolved.
5. If sending is unsafe or the budget is spent, `Lookup only and flag for review` leaves the order blocked. Lookup and human investigation can outlast the send window.

If lookup cannot resolve the attempt, seek trustworthy evidence, such as a settlement record matched to that exact attempt or provider confirmation that it cannot settle. Do not clear `UNRESOLVED` just because a lease, key, or retry budget expired. In production, cap lookup traffic too, spread it with backoff and jitter, and alert on the oldest unresolved attempt. Track database connection waits separately from provider latency: keeping the provider call outside the transaction protects the connection pool, not the provider.

**Key points**
- An empty lookup is not a decline and does not authorize a new charge.
- Bound actual sends with a durable count and an enforceable deadline, not just a worker lease.
- When sending must stop, keep looking up the original UUID or escalate without releasing the order.

## What Idempotency Across Services Is NOT

### It is not exactly-once delivery

The outbox publisher can send the same message twice if it crashes after publishing but before recording success. Use the payment UUID as the event ID here because each attempt emits one terminal event. The receiver maintains an *inbox*: a table of event IDs already applied by that consumer. It must write the inbox row and the local business change in the **same database transaction**. This Orders example handles `PAYMENT_CHARGED` only; a repeated delivery for the same event ID cannot apply the order update twice.

```sql
CREATE TABLE consumed_payment_event (event_id uuid PRIMARY KEY);

BEGIN;
WITH accepted AS (
    INSERT INTO consumed_payment_event (event_id)
    VALUES (:event_id)
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id
)
UPDATE customer_order
SET paid_payment_id = :payment_id
WHERE tenant_id = :tenant AND id = :order_id
  AND (paid_payment_id IS NULL OR paid_payment_id = :payment_id)
  AND EXISTS (SELECT 1 FROM accepted);
```

The snippet shows the transactional writes, not a complete broker listener. For a new event, require the `customer_order` update to match one row; if it does not, roll back the inbox insert too. To distinguish a duplicate from an unapplied new event, check the insert’s result separately in application code or return both the accepted and updated counts from the statement. A duplicate needs no update. Commit before acknowledging delivery, meaning before telling the broker it may stop delivering that event.

```mermaid
flowchart TD
    A["Receive payment event"] --> B{"Inbox insert wins?"}
    B -->|No| C["Commit no change"]
    B -->|Yes| D{"Order update succeeds?"}
    D -->|Yes| E["Commit inbox and order"]
    D -->|No| F["Roll back both writes"]
    C --> G["Acknowledge delivery"]
    E --> G
```
1. At `Receive payment event`, open a local transaction and try the insert in `Inbox insert wins?`.
2. A duplicate takes `Commit no change`; the earlier transaction already owns that event ID.
3. A new event tries `Order update succeeds?`. Success takes `Commit inbox and order`; failure takes `Roll back both writes`, leaving the event eligible for retry or investigation.
4. `Acknowledge delivery` follows either successful commit. A crash before commit leaves neither write; a crash after commit but before acknowledgment leads to harmless redelivery.

Writing the inbox in a separate transaction first can lose the effect after a crash. Writing the order first can repeat the effect after a crash. This local pattern does not cover an email or a remote charge; a remote side effect needs its own durable handoff and duplicate protection.

### It is not the HTTP verb

`PUT` expresses creation or replacement at a known URI and is defined as idempotent. It can fit a caller-named payment intent, a resource representing the desire to pay. If its implementation calls the provider unconditionally on every `PUT`, it still double-charges. A keyed `POST` fits this example because the server assigns the payment ID and protects the charge separately.

### It is not a retry policy

Give the caller, not the gateway, ownership of POST retries. For example, allow three total attempts within six seconds, including the first call and delays. Honor `Retry-After` only if it fits that budget. Stop on a final outcome or mismatch; follow the existing attempt on an order conflict. When a client deadline expires, it controls how long the caller waits, not whether the payment can settle. If three layers each make up to three attempts, an unguarded operation can produce up to `3 × 3 × 3 = 27` calls at the deepest layer.

**Key points**
- Commit the receiver’s event ID and local business effect together, then acknowledge delivery.
- An HTTP method describes the contract; it does not enforce the business invariant.
- Retry budgets control load and waiting time, not the outcome of a payment.

## Putting It All Together

The version on a fingerprint row tells you how to verify a retry, not which server wrote the row. Store it alongside the hash when the key is first reserved. On a conflict, read the winning row and rehash the incoming inputs with **that row’s version**. This applies to pending keys and to finalized keys whose responses are still replayable, including saved order conflicts. If an expired key is retained only for lookup, reject the POST as expired without needing to interpret its old hash.

```java
package com.example.payments;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.UUID;

public final class PaymentFingerprint {
    private PaymentFingerprint() {
    }

    public static String hash(int version, UUID orderId, long amountCents) {
        String canonical = switch (version) {
            case 1 -> "v1|USD|" + orderId + "|" + amountCents;
            case 2 -> "v2\n" + orderId + "\nUSD\n" + amountCents;
            default -> throw new IllegalStateException(
                    "Unsupported fingerprint version: " + version);
        };
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(canonical.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException failure) {
            throw new IllegalStateException(failure);
        }
    }

    public static boolean matches(int storedVersion, String storedHash,
            UUID orderId, long amountCents) {
        // Use the winning row's version, not this instance's write version.
        return storedHash.equals(hash(storedVersion, orderId, amountCents));
    }
}
```

```mermaid
flowchart LR
    A["Read v1 and write v1"] --> B["Deploy dual readers and write v1"]
    B --> C["Confirm every reader supports v2"]
    C --> D["Enable v2 writes"]
    D --> E["Retire v1 after verification drains"]
```
1. `Read v1 and write v1` is the starting fleet. If old rows lack a version column, label them as v1 before enabling another format.
2. `Deploy dual readers and write v1` adds verification for both formats without changing newly stored keys during the rollout.
3. `Confirm every reader supports v2` includes any instance that can receive a retry and any version you might roll back to.
4. `Enable v2 writes` affects only new reservations. When v1 and v2 writers race, the loser verifies with the committed winner’s version. Roll back the write setting if needed, not the compatible readers.
5. `Retire v1 after verification drains` means both unresolved v1 keys and final v1 keys still eligible for replay are gone from the verification path. An old pending key can outlive the normal replay window.

This example changes representation, not which inputs matter. Adding a payment-method reference changes the operation. Do not silently drop that reference while verifying under v1. Define how an omitted field maps to the old behavior and keep old keys on that behavior; reject a non-equivalent value for an old key. Enable new semantics only after every serving instance handles them.

Test the contract at the boundaries. Drop a `201` after commit, then repeat the POST and assert the same ID with no new provider send. Race two keys while the winner is unresolved and check the losing key’s saved conflict. Crash after provider success and verify that lookup completes the original attempt with one outbox row. Exhaust the send budget with empty lookups and verify that neither another sender nor a new key can charge the order.

Then purge the saved reply in a fixture containing several historical attempts and resolve with the original key; assert the exact ID, not the latest ID. Crash the consumer before commit and again after commit but before acknowledgment. Finally, route pending and finalized v1 and v2 retries to both configurations of the dual-reader release. The retirement job should use a time observed after commit, or a conservative margin backed by an enforced transaction bound, so it cannot shorten the public replay window.

**Key points**
- Roll out compatible readers before changing writers; verify using the persisted fingerprint version.
- Keep old verification code until pending keys and replayable final keys no longer need it.
- Test lost responses, expired replies, duplicate deliveries, and mixed versions explicitly.
