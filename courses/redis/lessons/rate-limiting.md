# Rate Limiting

At 09:00, a customer’s export job starts retrying `POST /exports` in a tight loop. The Java service has three replicas. All three accept work for the same customer, and the database runs out of connections before anyone notices the spike.

You add a counter to each replica and set the limit to 120 exports per minute. The database still struggles. Each replica enforces its own allowance, so together they can accept 360 exports per minute. Adding a replica to handle the load makes the effective limit higher.

You move the decision to Redis. All three replicas now consult the same record for that customer. You also give the customer an allowance of 20 exports at once, so a small batch can start immediately without waiting for its requests to be spaced out.

The next incident is different: Redis responds slowly. Your service stops taking on exports it cannot account for, but it does not tell customers they exceeded a limit. That distinction matters: exceeding a policy and being unable to check it are different failures with different remedies.

**Rate limiting is an admission policy that decides whether a request may start work based on a shared allowance, a time rule, and the identity that owns the allowance.**

## Choose the Admission Rule

Start with the resource you need to protect. An export creates a durable job, and every accepted job consumes database and worker capacity. Put the check before the insert, not after it. Authenticate and validate the request first so the limiter charges a known customer for work the service would otherwise accept.

```mermaid
flowchart TD
    A["Export request"] --> B["Authenticated tenant"]
    B --> C{"Shared allowance"}
    C -->|Available| D["Create export job"]
    C -->|Exhausted| E["Return 429"]
    C -->|Unknown| F["Return 503"]
```

1. The **Export request** enters the service before any export job is created.
2. The **Authenticated tenant** is the customer account established by the service’s security layer. All callers acting for that account share one allowance.
3. **Shared allowance** checks Redis rather than a counter tied to one Java replica.
4. If the allowance is available, **Create export job** runs. This is permission to attempt the insert, not a promise that it succeeds.
5. If the allowance is exhausted, **Return 429** tells the caller the policy denied admission.
6. If the allowance is unknown because Redis did not provide a decision, **Return 503** tells the caller admission is temporarily unavailable.

### Pick the right meaning of “120 per minute”

A *fixed window* counts requests in a named interval, such as 09:00:00 through 09:00:59. It is inexpensive, but a caller can spend 120 requests just before the minute changes and another 120 just after. That is fine for some reporting quotas and a poor fit for a service that cannot absorb the boundary burst.

An *exact sliding window* counts requests accepted in the preceding 60 seconds, regardless of the clock minute. One Redis implementation stores accepted requests in a sorted set, a collection ordered by a numeric score. It uses timestamps as scores and distinct request identifiers as members. Each check removes old entries, counts what remains, and inserts a member on admission. It enforces the trailing interval directly, at the cost of keeping one entry per accepted request and doing more work when old entries are removed.

A *token bucket* stores an allowance as a balance. Capacity limits how much balance can accumulate; a refill rate adds balance as time passes; each admission spends some. It needs only a small record per tenant, irrespective of how many requests passed through. It is not an exact trailing-window counter. A bucket starting full can spend its initial balance as well as tokens earned during the interval.

For exports, choose a capacity of 20 and a refill rate of two tokens per second. An idle tenant can start 20 exports immediately. A tenant that has exhausted the bucket earns the next token after 500 milliseconds. The sustained rate is 120 per minute, but the contract does **not** say “at most 120 in any 60 seconds.” If that is what a customer contract says, implement the sliding window instead.

### Decide what a token buys

The example charges one token per admitted export attempt. If the database insert later fails, the token stays spent. Refunding sounds fair, but it adds another operation whose outcome can be uncertain, and the failed attempt may already have consumed database capacity.

Choose the identity as carefully as the rate. Tenant identity protects a shared account across API keys. A limiter keyed by an untrusted header lets callers choose a fresh allowance on every request. A limit keyed by user identity alone can let a tenant multiply its allowance by adding users. Neither is equivalent to a tenant policy.

**Key points**
- Put admission before the expensive work, after authentication and cheap validation.
- Fixed windows permit boundary bursts; exact sliding windows retain request history.
- Token buckets bound the saved burst and the sustained rate, not every trailing interval.
- State what a token buys and who shares the balance.

## Implement a Redis Token Bucket

Use a Redis *hash*, a record of named fields, to store the balance and the last refill time. Represent one token as 1,000 integer units. Two units per millisecond therefore earn two tokens per second. Using integer units avoids fractional-token rounding in the stored balance.

Run the read, refill, decision, and write as a Redis Lua script. A script executes without other Redis commands interleaving on the server that owns the key. That property, called *atomic execution*, is what makes a shared balance safe under concurrent attempts. Sending separate commands from one Java method does not provide it.

```mermaid
flowchart TD
    A["Load balance and time"] --> B["Refill up to capacity"]
    B --> C{"One token available"}
    C -->|Yes| D["Spend one token"]
    C -->|No| E["Calculate wait"]
    D --> F["Save admitted state"]
    F --> G["Return decision"]
    E --> G
```

1. **Load balance and time** reads both hash fields. A missing key represents a full bucket.
2. **Refill up to capacity** adds units for elapsed milliseconds without letting the balance exceed the configured capacity.
3. **One token available** compares the refilled balance with the cost of one request.
4. On yes, **Spend one token** subtracts 1,000 units. **Save admitted state** writes the new balance and timestamp and sets the key’s expiration.
5. On no, **Calculate wait** computes when the missing units would be earned if nobody else spends them. It does not write the key: the next attempt can derive the same refill from the last saved state.
6. **Return decision** sends zero for admission or a positive wait in milliseconds for denial.

Add `org.springframework.boot:spring-boot-starter-data-redis` to the application. The examples use `StringRedisTemplate`, Spring Data Redis’s synchronous client API for string keys and values. Save the script as `src/main/resources/redis/export-bucket.lua`:

```lua
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local cost = 1000

local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)

local state = redis.call('HMGET', key, 'units', 'updated_at')
local units = tonumber(state[1])
local updated_at = tonumber(state[2])
if not units or not updated_at then
    units = capacity
    updated_at = now
end

local effective_now = math.max(now, updated_at)
local full_after = math.ceil(capacity / refill)
local elapsed = math.min(effective_now - updated_at, full_after)
units = math.min(capacity, units + elapsed * refill)

if units >= cost then
    units = units - cost
    redis.call('HSET', key, 'units', units, 'updated_at', effective_now)
    redis.call('PEXPIREAT', key, effective_now + full_after)
    return 0
end

return effective_now - now + math.ceil((cost - units) / refill)
```

`TIME` supplies the Redis server’s wall clock, so three application replicas do not contribute three competing clocks. It can move backward or jump forward. On a backward step, refill pauses until the clock passes the saved timestamp, and a denial’s wait includes the time needed to catch up. A forward jump can refill the bucket early, but not above capacity.

`PEXPIREAT` sets an absolute expiration deadline 10 seconds after the timestamp saved on admission. Even an empty bucket would be full by that deadline under the script’s clock rule, so forgetting it then is equivalent to keeping it. A shorter deadline is safe only if the actual saved balance would already have refilled to capacity.

```java
package com.example.ratelimit;

import java.util.List;
import java.util.Objects;
import java.util.UUID;

import org.springframework.core.io.ClassPathResource;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.stereotype.Component;

@Component
public final class ExportRateLimiter {
    private static final String KEY_PREFIX = "limit:exports:v1:";
    private static final String CAPACITY = "20000";
    private static final String REFILL_PER_MILLISECOND = "2";

    private final StringRedisTemplate redis;
    private final DefaultRedisScript<Long> script;

    public ExportRateLimiter(StringRedisTemplate redis) {
        this.redis = redis;
        this.script = new DefaultRedisScript<>();
        this.script.setLocation(new ClassPathResource("redis/export-bucket.lua"));
        this.script.setResultType(Long.class);
    }

    public long retryAfterMillis(UUID tenantId) {
        Objects.requireNonNull(tenantId, "tenantId");
        Long wait = redis.execute(
                script,
                List.of(KEY_PREFIX + tenantId),
                CAPACITY,
                REFILL_PER_MILLISECOND);
        if (wait == null || wait < 0) {
            throw new IllegalStateException("Invalid export rate-limit decision");
        }
        return wait;
    }
}
```

The `UUID` comes from the authenticated tenant mapping. It is not a tenant identifier accepted on trust from a request. The prefix includes both the policy and its version. Every replica serving `v1` must agree on its capacity, refill rate, and field meanings. Changing the prefix starts new buckets at full capacity, so a rollout using two prefixes can briefly give a tenant two allowances.

Set explicit timeouts in `application.yml`. These are example values for a service talking to nearby Redis, not universal defaults. Fit both into your request latency budget and measure the rate of timeouts under real contention.

```yaml
spring:
  data:
    redis:
      host: "${REDIS_HOST:localhost}"
      port: 6379
      connect-timeout: 200ms
      timeout: 100ms
```

At the HTTP boundary, translate a positive wait to `429 Too Many Requests` and round up to whole seconds in `Retry-After`. The header tells the caller when it is reasonable to try again; it does not reserve a token for that caller. This component returns the rejection response when there is one and invokes the job submission only on admission:

```java
package com.example.ratelimit;

import java.util.Optional;
import java.util.UUID;

import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Component;

@Component
public final class ExportAdmission {
    private final ExportRateLimiter limiter;

    public ExportAdmission(ExportRateLimiter limiter) {
        this.limiter = limiter;
    }

    public Optional<ResponseEntity<Void>> submit(
            UUID authenticatedTenantId, Runnable createJob) {
        long waitMillis;
        try {
            waitMillis = limiter.retryAfterMillis(authenticatedTenantId);
        } catch (DataAccessException | IllegalStateException unavailable) {
            return Optional.of(
                    ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).build());
        }

        if (waitMillis > 0) {
            long waitSeconds = Math.ceilDiv(waitMillis, 1000L);
            return Optional.of(ResponseEntity.status(HttpStatus.TOO_MANY_REQUESTS)
                    .header(HttpHeaders.RETRY_AFTER, Long.toString(waitSeconds))
                    .build());
        }

        createJob.run();
        return Optional.empty();
    }
}
```

A controller that receives an empty result can return `202 Accepted` after the job is durably recorded. The job submission sits outside the limiter’s exception handler, so a failed database insert is not misreported as a Redis failure.

**Key points**
- Store one bounded balance and one timestamp per active tenant.
- Execute the read, decision, and write in one Redis script.
- Expire state only once forgetting it is equivalent to a full refill.
- Use `429` for policy denial and `503` when admission cannot be checked.

## Under the Hood

The call to trace is `redis.execute(script, List.of(key), ...)`. The Java caller wants one decision; Redis must make that decision without letting another caller spend the same balance. These are two distinct pieces of work: sending the script invocation and executing it.

```mermaid
sequenceDiagram
    participant App as Export limiter
    participant Spring as Redis template
    participant IO as Lettuce
    participant Redis as Redis server
    App->>Spring: Execute script with one key
    Spring->>IO: Send EVALSHA
    IO->>Redis: Dispatch EVALSHA
    alt Script missing
        Redis-->>IO: NOSCRIPT
        IO-->>Spring: Script cache miss
        Spring->>IO: Send EVAL with script text
        IO->>Redis: Dispatch EVAL
    else Script cached
        Note over Redis: Resolve digest to script
    end
    Note over Redis: Read time and decide atomically
    Redis-->>IO: Integer decision
    IO-->>Spring: Complete command
    Spring-->>App: Return Long
```

1. **Export limiter** gives **Redis template** the script object, the one tenant key, and the numeric policy arguments as strings.
2. **Redis template** asks **Lettuce** to send `EVALSHA`, which identifies the script by a digest rather than sending the full source.
3. **Lettuce** dispatches `EVALSHA` to **Redis server**. The command carries the key and arguments as separate parts.
4. In the **Script missing** branch, **Redis server** replies `NOSCRIPT`. **Lettuce** surfaces that result to **Redis template**, which sends `EVAL` with the full script through **Lettuce**. The missing script did not run, so this fallback does not spend a token twice.
5. In the **Script cached** branch, **Redis server** resolves the digest to the stored script without needing its text again.
6. In either branch, **Redis server** reads its time and the bucket, calculates the decision, and applies any admission write before another command can act on that key.
7. **Redis server** sends an integer to **Lettuce**. **Lettuce** completes the command and **Redis template** returns a `Long`. **Export limiter** rejects null or negative results and returns the unboxed `long` to **Export admission**, which treats zero as admission and a positive value as a wait.

### What Spring builds and what it sends

At application startup, Spring Boot configures a Redis connection factory and a `StringRedisTemplate` when the starter and normal auto-configuration are in use. The usual starter client is Lettuce. The `ExportRateLimiter` constructor creates one `DefaultRedisScript<Long>` backed by a classpath resource. Constructing that object does not execute the script or preinstall it on Redis. Passing application startup checks, by itself, is not proof that the first admission call will succeed.

At request time, `RedisTemplate.execute` delegates scripting to Spring Data Redis’s `DefaultScriptExecutor`. The script object supplies a SHA-1 digest of the source. The executor serializes the key and arguments, selects the Redis integer return type for `Long`, and calls `evalSha` on the Redis scripting connection. Redis receives a key count of one: Lua gets the encoded tenant key in `KEYS[1]` and the policy values in `ARGV[1]` and `ARGV[2]`.

`EVALSHA` saves sending the script source on the common path. A new primary after a failover, a restart, or script cache removal can make the digest unknown. For `NOSCRIPT`, Spring Data Redis falls back to `eval` with the source. Keep the script text stable and pass configuration as arguments; generating separate source text per tenant produces unnecessary script digests and cache churn.

The application API is synchronous: the calling Java thread waits for a reply or failure. Lettuce uses Netty event-loop threads to perform socket I/O. Moving HTTP work to virtual threads changes the cost of waiting in Java; it does not make Redis execute more decisions in parallel on the same primary or reduce the number of commands those callers submit.

### What Redis does with two arrivals

Take an almost empty bucket. It has 998 units saved at millisecond 10,000. Suppose both script invocations read Redis `TIME` as millisecond 10,001. The first script reads 998, earns two units, and writes zero with timestamp 10,001. The second script reads the updated zero and earns nothing because the saved and current times match. It returns a wait of 500 milliseconds. Both calls can arrive concurrently, but neither can insert its hash read between the other call’s read and write.

Redis holds the script’s key as a hash and records its expiry separately from its field values. If the key has expired by the next lookup, the script reads it as missing and starts full. On denial, leaving the stored fields unchanged avoids a write and avoids extending the life of a record just because a caller keeps polling. On admission, `HSET` records the post-debit balance and saved timestamp, and `PEXPIREAT` sets the absolute cleanup deadline.

Atomic execution is not rollback. If a script writes and then hits an error, Redis does not generally undo earlier writes. This script calculates first and keeps the write path short. Nor does atomic execution tell the caller whether a timed-out command ran. The script may have completed before the network lost the response; no amount of local Java exception handling changes that fact.

### See It Yourself

Use a local Redis 8 instance and a disposable key. In one terminal, run `redis-cli MONITOR`. In another, issue the script and inspect the hash and expiry:

```bash
redis-cli --eval src/main/resources/redis/export-bucket.lua \
  limit:exports:v1:demo , 20000 2
redis-cli HGETALL limit:exports:v1:demo
redis-cli PTTL limit:exports:v1:demo
```

The comma separates the one key from the two arguments. If the key was absent, the first command returns zero. The hash and TTL are visible only while the key remains live; an idle bucket in this example expires after about 10 seconds. To watch the Spring path, set a breakpoint in `DefaultScriptExecutor.execute` and invoke the application against the same local Redis. The earlier `redis-cli --eval` already cached the same script text, so run `redis-cli SCRIPT FLUSH` first. Then compare the application's first call, where `MONITOR` shows `EVALSHA` followed by `EVAL`, with a later call that shows only `EVALSHA`. Keep `MONITOR` off busy production servers: it streams command traffic and can expose sensitive arguments.

**Key points**
- Spring tries `EVALSHA` first and falls back to source on `NOSCRIPT`.
- Lettuce handles network I/O; the synchronous Java caller still waits for a result.
- Redis orders competing checks on the key so a later script sees an earlier debit.
- Atomic execution prevents interleaving, not partial effects after script errors or ambiguity after timeouts.

## Keep the Limit Honest Under Load

The tempting shortcut is to build a window with `INCR` and then set its expiry in Java. `INCR` is atomic, but the two-command operation is not. Below, the first increment can succeed and its caller can disappear before setting the TTL. Later increments no longer return one, so nobody repairs the missing expiry. An active customer can stay blocked indefinitely.

```java
package com.example.ratelimit;

import java.time.Duration;

import org.springframework.data.redis.core.StringRedisTemplate;

public final class SplitCommandWindow {
    private final StringRedisTemplate redis;

    public SplitCommandWindow(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public boolean allow(String key) {
        Long count = redis.opsForValue().increment(key);
        if (count == null) {
            throw new IllegalStateException("Missing counter result");
        }
        if (count == 1L) {
            redis.expire(key, Duration.ofMinutes(1)); // Wrong: a separate command can be lost.
        }
        return count <= 120;
    }
}
```

If you want an expiring counter rather than a token bucket, move the counter and expiry logic into one script. This version starts a 60-second window on the first call and repairs a missing TTL on a counter left over by the broken version. It still allows a boundary burst and counts denied attempts; fixing execution does not change the policy.

```lua
local count = redis.call('INCR', KEYS[1])
if redis.call('PTTL', KEYS[1]) == -1 then
    redis.call('PEXPIRE', KEYS[1], 60000) -- Right: no other client can interleave.
end
return count
```

### Handle uncertainty explicitly

```mermaid
flowchart TD
    A["Admission check"] --> B{"Limiter result"}
    B -->|Admitted| C["Attempt job insert"]
    B -->|Denied| D["Return 429 with wait"]
    B -->|Decision unavailable| E["Admission not confirmed"]
    E --> F["Return 503 without retrying in the handler"]
```

1. **Admission check** sends the script before scheduling any export work.
2. **Limiter result** separates confirmed decisions from failures that leave admission unconfirmed.
3. **Attempt job insert** runs only when Redis has confirmed admission.
4. **Return 429 with wait** applies when Redis confirms that the balance cannot pay for the request.
5. **Admission not confirmed** includes timeouts and other limiter failures. After a timeout, the script may already have run.
6. The handler returns **503** without submitting a job or issuing another debit. This is not an at-most-once delivery guarantee: Lettuce can retransmit pending commands on reconnect.

Refusing work when the policy cannot be checked is called *fail closed*. This is the example’s choice because protecting the database is more important than accepting every export. *Fail open* is the opposite: admit work when the check is unavailable. It can make sense for a cheap endpoint with independent overload protection, but it removes the shared cap at the very moment a dependency is struggling. Document either choice at the endpoint instead of letting the Redis client’s retry settings decide it accidentally.

### Budget for a hot key and disappearing state

A *hot key* is a key receiving a disproportionate share of traffic. All decisions for one export tenant must reach the same Redis primary. A thousand denied attempts still require a thousand script executions and network replies. Sharding across tenants distributes different tenants’ keys, but splitting one tenant across independent buckets changes what the policy measures. For a flood, a coarse edge guard can reject obvious excess before it reaches this finer tenant policy.

Redis Cluster routes keys to fixed partitions called *hash slots*. This script declares one key, so its operations stay in one slot. If you later add an endpoint-wide balance and try to debit it atomically with the tenant balance, both keys must be in the same slot. Forcing every tenant key and one global key into the same slot can concentrate traffic on one primary. Do not add a second balance without deciding whether the two spends really need to be atomic.

An *eviction* removes a key under memory pressure before its intended expiry. Evicting an active bucket quietly grants a fresh balance. Likewise, replication to a Redis replica is asynchronous; promoting a replica that has not received the latest debit can restore tokens that were already spent. Size and isolate limiter storage so routine cache churn does not reset allowances. Where early key loss is unacceptable, a `noeviction` configuration can trade silent state loss for explicit write errors when memory runs out. It does not make failover loss impossible.

Track admitted, denied, and unavailable outcomes separately, alongside Redis command latency. A rise in denial with steady latency may simply mean the policy is working. A rise in unavailable responses with growing latency means the service is losing the ability to decide. Keep individual tenant IDs out of metric labels: one time series per tenant makes the monitoring system grow with your customer base.

**Key points**
- Atomic commands do not make a multi-command policy atomic.
- Do not retry a timed-out debit as though Redis definitely did nothing.
- Sharding spreads tenants, not the load on one tenant’s key.
- Treat eviction, write failure, and failover as distinct policy risks.

## What Rate Limiting Is NOT

```mermaid
flowchart LR
    A["Accepted export"] --> B["Concurrency cap"]
    A --> C["Idempotency record"]
    A --> D["Usage ledger"]
```

1. **Accepted export** means only that the current request passed admission.
2. **Concurrency cap** bounds how many jobs may run at once, even when rate admission allows more jobs to enter.
3. **Idempotency record** associates repeated submissions with the same logical job so they do not create duplicates.
4. **Usage ledger** records committed billable activity durably rather than inferring it from earlier admission decisions.

### Not a concurrency limit

A concurrency limit caps work currently in progress. A rate limiter caps admission over time. At two new exports per second, one tenant can accumulate 120 running exports if each takes a minute and the workers are allowed to start all of them. Use a bounded worker pool or a separate concurrency cap to protect threads and database connections. If the queue can grow without bound, limiting worker concurrency alone just moves the problem into the queue.

### Not duplicate prevention

*Idempotency* means repeating the same logical operation does not create an additional effect. A client that loses the `202` response may submit the same export again. A rate check can charge the second request, but it cannot tell that the job already exists. Use a client-supplied idempotency key scoped to the authenticated tenant, and enforce its uniqueness where you create the durable job. If returning an existing job should be free, make that part of the API contract; a preliminary lookup alone cannot prevent two simultaneous inserts.

### Not a billing record

A *usage ledger* durably records which billable events happened so you can reconcile them later. The bucket deliberately forgets idle keys, charges attempts rather than successes, and can lose a debit during failover. Keep billing records with durable job or completion data. Use the limiter to control the pace at which work arrives, not to reconstruct what a customer owes.

**Key points**
- Rate controls arrival; concurrency controls in-flight work.
- An admission token cannot tell whether an export is a duplicate.
- Expiring, approximate admission state cannot serve as a billing ledger.

## Putting It All Together

A production rollout needs a testable policy, not just a script that returns numbers. Write the service contract in concrete terms: one token per export attempt, 20 saved tokens, two tokens earned per second, and no job submission without a confirmed admission. A denied caller receives `429` with a wait; a caller whose admission could not be checked receives `503`.

```mermaid
flowchart TD
    A["Authorized tenant and valid request"] --> B["Versioned tenant bucket"]
    B --> C{"Confirmed admission result?"}
    C -->|Admitted| D["Submit export job"]
    D -->|Durably recorded or valid replay resolved| E["Return 202"]
    D -->|Submission failed| H["Handle job submission failure separately"]
    C -->|Denied| F["Return 429"]
    C -->|No confirmed decision| G["Return 503"]
```

1. The **authorized tenant** supplies the stable account identifier shared by callers across Java replicas.
2. **Versioned tenant bucket** selects one Redis key and one policy version for that account.
3. A zero result confirms admission; a positive result confirms denial. If no decision is confirmed, the service does not assume that no token was spent.
4. On confirmed admission, **Submit export job** attempts to record the job. Return **202** only after durable recording or resolution to an existing job under the idempotency contract. Handle job submission failures separately from limiter failures.
5. On exhaustion, **Return 429** communicates a policy denial without creating a job.
6. On unavailability, **Return 503** communicates that the decision could not be confirmed, also without creating a job.

Test concurrency against real Redis, not just a mock of the Java client. To verify atomic spending without racing the production refill clock, use a disposable key and seed two tokens with a timestamp far enough in the future to prevent refill during the test. Release 20 callers together. Expect exactly two admissions, an `HGET` balance of zero, and positive waits for the other 18. The future timestamp exercises the same guard that prevents credit after a backward clock step. Separately, seed an empty bucket with a timestamp at least 10 seconds in the past and verify that an admission leaves 19 tokens. Use a distinct key for each test.

Test failure handling separately. Make the Redis call unavailable and verify that the job creation function is never invoked. Run a load test with one hot tenant and another with traffic spread across tenants. The first exposes contention at one primary; the second helps distinguish Redis saturation from client or application limits. Inspect latency and unavailable outcomes, not just how many requests Redis correctly denied.

Finally, change the policy as deliberately as you change a public API. Keep all replicas on one interpretation of a key during the rollout. If a new namespace is necessary, account for the fresh burst it grants. If the service needs a safety margin even through state loss or failover, put that margin in worker concurrency and queue capacity rather than assuming Redis timing can supply it.

**Key points**
- Publish capacity, refill rate, charge point, and failure behavior as one contract.
- Verify concurrent spending, refill, and dependency failure independently.
- Coordinate policy versions across replicas and plan for fresh balances.
- Keep the downstream service safe even when limiter state is lost.
