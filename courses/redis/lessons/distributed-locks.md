# Distributed Locks

Two copies of an invoice service run on separate machines. At 02:00, both pick up invoice `42` and regenerate its PDF. The work takes two seconds, and both copies use the same storage key. You want one copy to do the work and the other to skip it.

You start with Java’s `synchronized`. It keeps two threads in one Java Virtual Machine (JVM) from executing the protected code at the same time if both synchronize on the same monitor. The other machine has its own JVM and its own lock, so the nightly job still runs twice.

You move the decision to Redis. Both copies ask Redis to create the same key. Once one succeeds, the other gets a contention result if its command executes on the same Redis primary while the key is still live. You give the key an expiry so a process that crashes does not leave invoice `42` locked forever.

Then a worker pauses for longer than the expiry. Another worker acquires the lock and writes a fresh PDF. The first worker resumes and can still write its stale PDF. Redis took away the lock, but it could not take away the worker’s ability to write.

**A distributed lock lets separate processes coordinate exclusive access to a resource. In this Redis design, a lease limits how long the permission lasts.**

## Start With the Guarantee You Need

A *lease* is permission that expires. A worker that holds a Redis lease can voluntarily release it, but if the worker disappears, Redis eventually treats the key as absent. This trades permanent blockage for a different risk: an old worker may still be running when a new worker acquires the lease.

Decide whether you are protecting *effort* or *state*. If two workers occasionally render the same PDF but publishing the same result twice is harmless, you are protecting effort. A Redis lease can save CPU and storage calls without becoming a dependency for correctness. If a stale PDF can replace a newer one, you are protecting state. The storage operation needs a rule that rejects the stale write.

Here, a *document revision* is a number that increases when the source data for an invoice changes. Suppose worker A reads revision `7`, then pauses. Worker B reads revision `8` and publishes it first. The destination can reject A’s later write by comparing revision `7` with the revision it already accepted. The Redis lease reduces the chance of overlapping renders; the revision check decides which result can become visible.

```mermaid
flowchart TD
    A["Invoice job"] --> B{"Would overlap hurt correctness?"}
    B -->|No| C["Optional Redis lease"]
    B -->|Yes| D["Destination checks the write"]
    D --> E["Optional lease saves rendering work"]
```

1. The **Invoice job** begins with a question about correctness, not a choice of lock library.
2. **Would overlap hurt correctness?** asks what happens if both workers proceed or an old worker resumes late.
3. On **No**, an **Optional Redis lease** can reduce repeat work without being required for a correct result.
4. On **Yes**, **Destination checks the write** means the system accepting the result enforces the rule that would otherwise be broken.
5. Once that rule is in place, the **Optional lease saves rendering work** by keeping most competing workers out of an expensive operation.

Choose the lock key according to what actually conflicts. If all renders of invoice `42` compete to update one published PDF, use a key such as `locks:invoice:42`, not `locks:invoice:42:revision:7`. Including the revision would let two workers hold different leases while competing for the same destination. Conversely, one key for all invoices would serialize unrelated jobs.

Decide what a worker does on contention, meaning another worker already holds the lease. A recurring scan can skip and revisit the invoice on its next pass. A queue consumer must follow the queue’s retry rules; discarding the message might discard the only request to render that revision. Skipping is a scheduling decision, not proof that another worker finished the job.

**Key points**
- A lease bounds permission, not the lifetime of a Java thread.
- Lock the resource that conflicts, not the worker or attempt.
- If stale writes matter, make the destination reject them.

## Build a Lease With Spring Data Redis

Add the Spring Boot starter `org.springframework.boot:spring-boot-starter-data-redis`. It provides Spring Data Redis and uses the Lettuce Redis client by default. This example uses `StringRedisTemplate`, which sends string keys and values and exposes a synchronous API: the calling thread waits for the Redis reply.

```yaml
spring:
  data:
    redis:
      host: localhost
      port: 6379
      connect-timeout: 1s
      timeout: 500ms
```

Put this configuration in `application.yml`. The connection and command timeouts are example values, not production defaults to copy blindly. They control different waits from the lease duration. A command can time out after Redis has applied it, and a lease can expire while the application is still working.

### Acquire and release

The acquire command is `SET key token NX PX milliseconds`. `NX` means set the key only if it does not exist. `PX` assigns the expiry in milliseconds. The *ownership token* is a fresh, unpredictable value generated for each acquire attempt, not a worker name. Redis evaluates the condition and sets the value and expiry in one command. Splitting acquisition into `SETNX` and `PEXPIRE` leaves a window where a process can crash after creating a key with no expiry.

```bash
redis-cli SET locks:invoice:42 demo-owner-a NX PX 10000
redis-cli PTTL locks:invoice:42
```

Use these commands against a local Redis instance. `SET` replies `OK` if it acquires the lease and returns a null reply if the key already exists. `PTTL` reports the remaining time in milliseconds, `-2` for an absent key, or `-1` for a key with no expiry. A lease key with no expiry is a protocol error worth investigating.

To release, compare the key’s current value with the token for this attempt, then delete only if they match. Both steps must run as one Redis operation. The following Lua script runs inside Redis, so another client’s command cannot run between `GET` and `DEL`.

```java
package com.example.locking;

import java.time.Duration;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.stereotype.Component;

@Component
public final class RedisInvoiceLocks {

    private static final DefaultRedisScript<Long> RELEASE = new DefaultRedisScript<>("""
            if redis.call('GET', KEYS[1]) == ARGV[1] then
                return redis.call('DEL', KEYS[1])
            end
            return 0
            """, Long.class);

    private final StringRedisTemplate redis;

    public RedisInvoiceLocks(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public Optional<Lease> tryAcquire(long invoiceId, Duration lifetime) {
        long milliseconds = lifetime.toMillis();
        if (milliseconds <= 0) {
            throw new IllegalArgumentException("Lease must last at least one millisecond");
        }

        Lease lease = new Lease("locks:invoice:" + invoiceId, UUID.randomUUID().toString());
        Boolean acquired = redis.opsForValue()
                .setIfAbsent(lease.key(), lease.token(), Duration.ofMillis(milliseconds));
        if (acquired == null) {
            throw new IllegalStateException("Lease acquisition requires a direct Redis reply");
        }
        return acquired ? Optional.of(lease) : Optional.empty();
    }

    public boolean release(Lease lease) {
        Long removed = redis.execute(RELEASE, List.of(lease.key()), lease.token());
        if (removed == null) {
            throw new IllegalStateException("Lease release requires a direct Redis reply");
        }
        return removed == 1L;
    }

    public record Lease(String key, String token) {
        @Override
        public String toString() {
            return "Lease[key=" + key + "]";
        }
    }
}
```

This component expects immediate results. Do not call it inside a Redis pipeline, which batches commands and reads replies later, or inside a Redis transaction that queues commands for later execution. An absent immediate result is not proof of contention. The `Lease` record also keeps the ownership token out of its default string representation; logs need the outcome, not the value that authorizes release.

### Keep cleanup separate from the result

In Java, `finally` runs when control exits the `try` block, including on an exception. It does not run if the process is killed outright. The expiry handles that case. If release fails because Redis cannot be reached, preserve the original work outcome and report cleanup separately. Otherwise a release error can hide the exception that actually caused the job to fail.

```java
package com.example.locking;

import java.time.Duration;

import org.springframework.dao.DataAccessException;
import org.springframework.stereotype.Component;

@Component
public final class InvoiceRenderAttempt {

    private static final System.Logger LOG =
            System.getLogger(InvoiceRenderAttempt.class.getName());

    private final RedisInvoiceLocks locks;

    public InvoiceRenderAttempt(RedisInvoiceLocks locks) {
        this.locks = locks;
    }

    public boolean run(long invoiceId, Runnable renderAndPublish) {
        var acquired = locks.tryAcquire(invoiceId, Duration.ofSeconds(10));
        if (acquired.isEmpty()) {
            return false;
        }

        var lease = acquired.orElseThrow();
        try {
            renderAndPublish.run(); // The destination still enforces the write rule.
            return true;
        } finally {
            try {
                if (!locks.release(lease)) {
                    LOG.log(System.Logger.Level.WARNING, "Lease gone at release: {0}", lease.key());
                }
            } catch (DataAccessException failure) {
                LOG.log(System.Logger.Level.WARNING,
                        "Redis release not confirmed for " + lease.key(), failure);
            }
        }
    }
}
```

A return value of `false` means this attempt did not start the callback because Redis reported contention. A return value of `true` means the callback returned normally; it does not mean that the lease remained valid throughout. Acquisition errors propagate, so a caller cannot mistake an unavailable Redis instance for ordinary contention. The callback must finish its work before returning. If it only submits a task to an executor, `finally` can release the lease before that task starts.

```mermaid
flowchart TD
    A["Worker tries acquisition"] --> B{"Acquisition outcome"}
    B -->|Acquired| C["Run work"]
    B -->|Key exists| D["Skip this attempt"]
    B -->|Error| E["Report acquisition failure"]
    C -->|Returns or throws| F["Release if token matches"]
```

1. **Worker tries acquisition** sends the conditional write with an expiry.
2. **Acquisition outcome** distinguishes confirmed acquisition, confirmed contention, and failure to get a usable result.
3. On **Acquired**, **Run work** calls the synchronous callback.
4. On **Key exists**, **Skip this attempt** returns without invoking the callback.
5. On **Error**, **Report acquisition failure** passes the exception to the caller rather than guessing who owns the key.
6. Whether the callback returns or throws, **Release if token matches** attempts cleanup without deleting another owner’s lease.

**Key points**
- Acquire with one conditional command that also sets expiry.
- Generate a different ownership token for every attempt.
- Release with an atomic comparison and delete.
- Treat contention, acquisition failure, and cleanup failure as distinct outcomes.

## Under the Hood

With the starter and the default Lettuce client, Spring Boot auto-configures a `LettuceConnectionFactory` if no `RedisConnectionFactory` bean is supplied. It auto-configures a `StringRedisTemplate` if there is a single candidate `RedisConnectionFactory` and no `StringRedisTemplate` bean. Spring creates the two components and passes their dependencies through their constructors. The static `DefaultRedisScript` holds the release script definition in the application. It does not install a job or script that runs in Redis at startup. This startup path does not acquire a lease. The key may already exist from another worker or an earlier process; this component attempts to create it when `tryAcquire` runs.

```mermaid
sequenceDiagram
    participant W as Worker
    participant T as Template
    participant L as Lettuce
    participant R as Redis
    W->>T: opsForValue().setIfAbsent with expiry
    T->>L: Send SET with NX and EX 10
    L->>R: Write command bytes
    R-->>L: OK or null
    L-->>T: Complete command result
    T-->>W: true or false
    alt Acquired
        W->>W: Render and publish
        W->>T: Execute release script
        T->>L: Send EVALSHA
        L->>R: Run script by hash
        opt Script missing
            R-->>L: NOSCRIPT
            L-->>T: Script cache miss
            T->>L: Send EVAL with source
            L->>R: Run script from source
        end
        R-->>L: Integer result
        L-->>T: Complete script result
        T-->>W: One or zero
    end
```

1. **Worker** calls `setIfAbsent` with an expiry on the value operations provided by **Template**.
2. **Template** serializes the key and token, then uses its Redis connection to ask **Lettuce** to send `SET` with `NX` and `EX 10` for the ten-second duration in this example.
3. **Lettuce** writes the command bytes to **Redis** over a network connection.
4. **Redis** returns `OK` if it created the key or a null reply if a live key already existed.
5. **Lettuce** completes the pending command result, and **Template** returns `true` or `false` to **Worker**.
6. In the **Acquired** branch, **Worker** renders and publishes. If acquisition returned `false`, this branch never runs.
7. **Worker** passes the release script, key, and token to **Template**. **Template** first asks **Lettuce** to send `EVALSHA`, which identifies the script by its hash.
8. **Lettuce** sends that command to **Redis**. In the **Script missing** branch, **Redis** replies `NOSCRIPT`, and **Lettuce** reports the error to **Template**. Spring Data Redis then sends `EVAL` with the script source through **Lettuce** so **Redis** can run it.
9. **Redis** returns an integer result, **Lettuce** completes the script call, and **Template** gives **Worker** `1` for a deleted key or `0` for an absent key or different token.

### The acquire call, from Java thread to Redis key

`StringRedisTemplate` specializes `RedisTemplate<String, String>` for string serialization. The value operation obtains a `RedisConnection` through the template’s connection handling. The connection adapts Spring Data Redis operations to Lettuce commands. The application uses a synchronous interface, but Lettuce uses Netty event-loop threads for network I/O. A Netty *event loop* dispatches I/O events on its thread; that thread does not run your invoice callback in this example. The calling application thread waits for the result, then continues with the callback on that same thread.

Across the socket, the command is encoded using RESP, the Redis wire protocol. The client tracks pending commands so replies can complete the corresponding calls. There is no thread waiting *in Redis* for the lease to become available. If another worker holds it, Redis sends a null result for the conditional write as soon as it executes the command.

On the Redis node, the command executor evaluates the existence check and performs the write as one operation with respect to other commands. The database stores a string value under the lock key and tracks the expiry timestamp separately from that value. The server can remove expired keys when accessed and can also remove them during its active expiry work. An expired key does not have to be physically removed by a scheduled pass before `SET NX` can succeed. Otherwise delayed cleanup would silently extend the lease.

The lease starts on the Redis server, not when the Java worker receives `true`. Outbound delay can postpone acquisition; time spent returning and processing the reply consumes part of the lease. If a JVM pauses immediately after Redis accepts the command, the worker can resume with an acquisition result that no longer represents current ownership. A local monotonic timer such as `System.nanoTime()` can help a worker avoid starting work after a long wait, but it cannot prevent a pause between the last check and the write.

### The release call, from script hash to deletion

Spring Data Redis uses its script executor to serialize the key and argument, send `EVALSHA`, and fall back to `EVAL` on a script cache miss. A *script cache* is Redis’s store of known script bodies indexed by hash. It is separate from the invoice keys; for example, a Redis restart can leave the script cache empty even if some database data was restored. Reusing the `DefaultRedisScript` object also avoids rebuilding the script definition for each release.

Redis supplies the key as `KEYS[1]` and the expected token as `ARGV[1]`. If a new worker already acquired the key, `GET` returns that new token and the script leaves it alone. If the key is absent, the comparison also fails. When the value matches, `DEL` removes the key and its expiry. Atomic execution here means other clients cannot interleave commands with those script steps on that Redis node. It does not make the completed operation durable across failover.

Keep the script short. Redis cannot interleave other commands on that node while this script runs. The one-key comparison and deletion need no application loop, no scan of the database, and no network round trip between the check and delete.

### See It Yourself

Run this in a second terminal connected to a disposable local Redis instance, then exercise the Java component:

```bash
redis-cli MONITOR
```

`MONITOR` streams commands processed by the server. Look for a single `SET` containing both `NX` and an expiry option, then `EVALSHA` at release. On a fresh script cache, look for the subsequent `EVAL`. The monitor output can also show the `GET` and, for a matching token, the `DEL` executed by the script. Lettuce chooses the command option order; that order is not the property you are testing.

Set a breakpoint at the first line inside the callback. While that thread is paused, run `redis-cli PTTL locks:invoice:42` from a separate terminal to watch the lease decay. Let it expire, start a different worker on the same invoice, then resume the first. The old worker can still enter the destination call, but its release cannot delete the new worker’s lease. Use local data only: `MONITOR` has overhead and can expose command arguments, including lease tokens.

**Key points**
- Startup builds client and script objects; a run-time command creates each lease.
- Redis decides acquisition; the calling Java thread performs the work.
- The lease can age before the acquisition reply reaches the worker.
- Script atomicity protects the compare-and-delete operation on one Redis node.

## Design for Pauses, Failover, and Load

The most direct release bug is an unconditional `DEL` in `finally`. Worker A acquires a ten-second lease, pauses for eleven seconds, and resumes after worker B has acquired the same key. If A deletes the key by name alone, worker C may enter while B is still running. A separate `GET` followed by `DEL` is also wrong: A can observe its own token, pause, and delete B’s key when it returns.

```java
package com.example.locking;

import org.springframework.data.redis.core.StringRedisTemplate;

public final class UnsafeInvoiceUnlock {

    private final StringRedisTemplate redis;

    public UnsafeInvoiceUnlock(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public void release(RedisInvoiceLocks.Lease lease) {
        redis.delete(lease.key()); // Wrong: the key may now belong to another attempt.
    }
}
```

Use the atomic `release` method from `RedisInvoiceLocks` instead. That fix protects B’s lease from A’s cleanup. It does not protect B’s result from A’s late publish. Those are different bugs at different boundaries.

```mermaid
sequenceDiagram
    participant A as Worker A
    participant R as Redis
    participant B as Worker B
    participant D as Destination
    A->>R: Acquire with token A
    Note over A,R: A pauses past expiry
    B->>R: Acquire with token B
    B->>D: Publish revision 8
    D-->>B: Accepted
    A->>D: Publish revision 7
    D-->>A: Rejected as stale
    A->>R: Release with token A
    R-->>A: Zero (token differs or key is absent)
```

1. **Worker A** acquires the invoice lease from **Redis** with token A.
2. **Worker A** pauses past expiry. **Redis** no longer treats A’s key as live, even though the JVM has not exited.
3. **Worker B** acquires the same key from **Redis** with token B.
4. **Worker B** publishes revision `8` to **Destination**, which accepts it.
5. **Worker A** resumes and tries to publish revision `7`. **Destination** rejects it because it already has revision `8`.
6. **Worker A** asks **Redis** to release with token A. **Redis** returns zero because the key no longer contains token A, whether B’s lease is still live or the key is already absent.

### Make the state change conditional

For a compact example, store the PDF and the published revision in PostgreSQL. The primary key gives each invoice one publication row. The `WHERE` clause is part of the write, so two publishers cannot both make decisions from a stale application-side read.

```sql
CREATE TABLE invoice_publication (
    invoice_id bigint PRIMARY KEY,
    revision bigint NOT NULL,
    pdf bytea NOT NULL
);

PREPARE publish_invoice (bigint, bigint, bytea) AS
    INSERT INTO invoice_publication (invoice_id, revision, pdf)
    VALUES ($1, $2, $3)
    ON CONFLICT (invoice_id) DO UPDATE
        SET revision = EXCLUDED.revision,
            pdf = EXCLUDED.pdf
        WHERE invoice_publication.revision < EXCLUDED.revision -- Reject older or equal revisions.
    RETURNING revision;
```

`RETURNING` yields a row for an accepted insert or update and no row when the conflict condition rejects the write. Use a revision read from the same source snapshot that produced the PDF; do not relabel stale content with the latest revision just before publishing. Equal revisions are rejected here because the design treats the first successful render of a revision as sufficient.

For large files, store each result under a unique, immutable object key and have PostgreSQL publish the pointer with that same conditional update. A rejected write may leave an unreferenced object to clean up later, but it does not overwrite the visible file. Updating a pointer conditionally is not enough if both workers overwrite the same object key first.

A *fencing token* is an increasing number issued to each admitted owner and compared by the destination on each protected write. It is useful when lock ownership order, rather than the source document’s revision order, determines which write is stale. The UUID used by the Redis script is not a fencing token: it proves equality with the current owner, not ordering. If you need fencing, use an authority that preserves token order across the failures you support, and have the destination persist and check the accepted token. Issuing a token without checking it at the destination does not fence anything. A Redis counter on a primary with asynchronous replication is not by itself a guarantee that the counter cannot move backwards after failover.

### Decide what to do when Redis cannot answer

A *primary* accepts writes. A *replica* copies them, and with asynchronous replication the primary can acknowledge a write before a replica receives it. If the primary fails in that window and the replica is promoted, the new primary may have no record of an acknowledged lease. Another worker can acquire the key while the first worker still believes it has time left. This also matters for a key deleted early by an eviction policy that removes keys under memory pressure. Do not put correctness assumptions on lease keys in a cache configured to evict them. Prevent eviction of lease keys or isolate the coordination workload; also handle the write errors a non-evicting instance can return when it reaches its memory limit.

A timeout after sending `SET` means you do not know the outcome. Redis may have installed the lease while the reply was lost. The example does not run the job on an uncertain acquisition. If the key exists, expiry makes it available again. Do not translate this case to “another worker has it,” and do not assume that retrying a timed-out write tells you whether the first command succeeded.

### Choose a waiting policy and a lease budget

The example uses a ten-second lease for work that usually takes two seconds. Choose that budget using measured tail latency, including pauses and downstream waits, not just average render time. A longer lease reduces overlap when work is slow but delays recovery when a worker dies. Renewal can accommodate variable work, but it adds a recurring network operation and must compare the token and extend expiry atomically. Renewal cannot restore a lease that has already expired or protect a downstream write on its own.

For a hot invoice, retries from many consumers can send hundreds of useless requests while the winner renders. Prefer skipping when the scheduler can revisit the item. If you must retry, bound attempts by a deadline and add *jitter*, a random variation in retry delays, so contenders do not wake together. Measure acquisition latency, contention, acquisition errors, callback duration, and releases that return zero separately. Avoid invoice IDs as metric labels: the number of distinct values would grow with the workload.

**Key points**
- Token-checked release protects other owners, not their output.
- Failover and eviction can remove a lease before its scheduled expiry; a paused worker can resume after the lease expires normally.
- A timeout is an unknown outcome; do not turn it into permission.
- Budget lease length, retries, and recovery together.

## What Distributed Locks Are NOT

```mermaid
flowchart TD
    A["Redis lease"] -->|Does not control| B["A paused worker"]
    A -->|Does not record| C["Completed business work"]
    A -->|Does not combine| D["Independent writes"]
```

1. **Redis lease** is a time-limited permission recorded on a Redis node.
2. **A paused worker** can resume after the permission expires. The lease does not control its Java thread.
3. **Completed business work** needs a durable record if a future attempt must know what happened. The lease key does not supply that record.
4. **Independent writes** to Redis, PostgreSQL, and another service do not commit together just because a worker holds a lease.

### Not a Java monitor

A *monitor* is the JVM mechanism used by `synchronized` to coordinate threads acquiring the same object’s lock. Java releases that monitor when a thread exits the synchronized block. A Redis lease is different: expiry can arrive in the middle of the protected code. Checking Redis immediately before writing does not close that gap either. The worker can pause after the check, which is why the destination needs to enforce the rule as part of the write.

### Not an exactly-once guarantee

An *idempotent* operation has the same intended effect when retried with the same input. If a worker publishes the PDF and crashes before acknowledging its queue message, the queue can redeliver that message after the lease expires. The revision check makes the repeated publication harmless. For a non-repeatable effect, such as sending a bill through an external service, use a durable operation identifier that the destination recognizes across retries. Acquiring a second lease cannot tell you whether the first request reached that service.

### Not a transaction across systems

A database transaction commits or rolls back a group of changes in that database. A Redis lease cannot roll back a PostgreSQL commit or undo a call to an external service. If the whole invariant is in PostgreSQL, start with a constraint, a conditional update, or a database transaction. Add Redis only if you need to save meaningful work outside the transaction. In particular, do not keep a database transaction open for the duration of a slow render just to avoid another worker starting it.

**Key points**
- A Redis lease cannot suspend or stop Java code.
- Duplicate delivery needs a rule at the effect boundary.
- Prefer one database operation when it already expresses the invariant.

## Putting It All Together

For the invoice job, first make publication safe without Redis: publish a PDF only if its revision advances the stored revision. Next, add `RedisInvoiceLocks` to avoid redundant renders while workers are healthy. If contention occurs, let the recurring scan revisit the invoice. If Redis cannot confirm acquisition, record the error and follow the job’s retry policy. That design separates business correctness from an optimization that can fail on its own.

```mermaid
flowchart TD
    A["Scanner finds invoice"] --> B["Try Redis lease"]
    B -->|Busy| C["Revisit on next scan"]
    B -->|Error| D["Report and retry by policy"]
    B -->|Acquired| E["Render source revision"]
    E -->|Render succeeded| F["Publish if revision advances"]
    E -->|Render failed| G["Release matching token"]
    F -->|Accepted rejected or error| G
```

1. **Scanner finds invoice** identifies a candidate for rendering; it does not claim exclusive ownership.
2. **Try Redis lease** asks Redis to admit one worker for the invoice key.
3. On **Busy**, **Revisit on next scan** avoids waiting on a key the worker does not own.
4. On **Error**, **Report and retry by policy** keeps infrastructure failure distinct from contention.
5. On **Acquired**, **Render source revision** produces output tied to the exact revision read.
6. If rendering succeeds, **Publish if revision advances** lets the destination decide whether the result is newer than the one already visible.
7. **Release matching token** runs after a render failure and after publication, whether the destination accepted the update, rejected it, or raised an error.

Verify the two guarantees independently. First, contend for one invoice key from two processes and confirm that a healthy owner keeps the other process out. Then let A’s lease expire, acquire with B, and attempt release with A’s token while B’s key is still live. Assert that the release returns zero and B’s key remains unchanged. This tests the lock protocol, not the publication rule.

Next, publish revision `8` and deliberately attempt revision `7`, without depending on any Redis timing. Assert that revision `8` and its PDF remain visible. Finally, test a lost acquire reply and a process killed before cleanup. The former must not start a callback on an unknown result; the latter must leave a lease that another worker can acquire after expiry. These tests reveal why a lock that passes every ordinary contention test can still permit a stale write unless the destination rejects it.

**Key points**
- Let Redis decide who usually starts the expensive work.
- Let the destination decide which result becomes visible.
- Test expiry and stale publication separately from ordinary contention.
