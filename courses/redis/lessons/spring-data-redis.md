# Spring Data Redis

The checkout team needs a cart preview that shows the item count and subtotal without loading every cart line on every page view. The database still owns the cart. Redis holds a copy of the preview that checkout can rebuild when it is missing.

The first implementation works on one developer’s laptop. Then a second service tries to read the same data with `redis-cli` and cannot recognize the keys or values. During a deployment, the new Java class cannot read some of the old entries either. Both failures come from treating the Java object as the storage format.

The team changes the contract. A key such as `checkout:cart-summary:v1:42` names one preview. Its value is a JSON string with three fields. Each successful write gives the key a ten-minute **time to live**, or TTL: the amount of time Redis should keep the key before it expires.

Now the Java service and an operator can inspect the same entry. A missing preview is an expected result, a Redis outage is a different result, and a malformed value is evidence that somebody broke the storage contract. The application can handle each case deliberately.

**Spring Data Redis is a Spring library that turns Java operations into Redis commands through a connection factory and a template, with explicit rules for converting keys and values to bytes.**

## Start With the Storage Contract

A Redis **key** identifies an entry. A Redis **string** is a value type that stores a sequence of bytes; it can hold JSON, plain text, or binary data. Redis does not know whether the bytes represent a Java record. The application chooses the **serialization format**, the rule for turning a value into bytes and reading it back.

For this preview, use one Redis string per cart. The entire preview is read together and replaced together. A Redis hash, which stores named fields, would make more sense if consumers usually needed just one field or writers had to update fields independently. Here, whole-value replacement keeps the item count and subtotal from two different snapshots from being mixed by separate field writes.

The contract includes the key, the JSON shape, the units, and the expiry rule. `subtotalCents` is an integer count of cents in a checkout flow that uses one currency. `cartId` appears in both the key and the payload so a reader can detect a payload written under the wrong key. `v1` identifies the storage format, not the application release.

```mermaid
flowchart LR
    A["Cart summary"] --> B["Versioned key"]
    A --> C["JSON payload"]
    B --> D["Redis string entry"]
    C --> D
    D --> E["Ten-minute expiry"]
```

1. **Cart summary** is a snapshot of one cart’s ID, item count, and subtotal in cents.
2. **Cart summary → Versioned key** uses the cart ID to choose a stable address, such as `checkout:cart-summary:v1:42`.
3. **Cart summary → JSON payload** encodes all three fields so readers can reconstruct one complete snapshot.
4. **Versioned key → Redis string entry** selects the entry to replace, while **JSON payload → Redis string entry** supplies its new value.
5. **Redis string entry → Ten-minute expiry** gives the replacement a lifetime. A read does not refresh it; a successful replacement starts a new ten-minute lifetime.

A **cache miss** means the key is absent when Redis answers. Expiry is one reason; deletion and a key that was never written look the same to the reader. That is acceptable because the cart preview is disposable. A cache miss does not mean the cart is empty, and the TTL does not prove that the preview reflects the latest database state.

Use the Spring Boot Redis starter to get Spring Data Redis and the default Redis client, Lettuce. The following dependencies belong in a Maven project whose Spring Boot `4.2.0` parent or dependency management supplies their versions. The second dependency supplies the Jackson 3 JSON mapper used in the example.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-data-redis</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-json</artifactId>
    </dependency>
</dependencies>
```

Use `application.yml` to make the local endpoint and timeouts visible. The connection timeout limits connection establishment; the Redis timeout configures the client’s command wait. Neither is a deadline for the whole checkout request. These values illustrate a local configuration, not a production sizing recommendation.

```yaml
spring:
  data:
    redis:
      host: ${REDIS_HOST:localhost}
      port: ${REDIS_PORT:6379}
      connect-timeout: 1s
      timeout: 250ms
```

**Key points**
- Choose the Redis data type from the way the application reads and writes the value.
- Treat the key, encoding, units, and expiry rule as one storage contract.
- An absent preview says nothing about whether the database cart exists.

## Write the Java Adapter

`RedisTemplate` runs Redis operations and handles serialization. `StringRedisTemplate` specializes it for string keys and string values. That makes the boundary visible: Jackson converts the Java record to JSON text, and the template converts that text and its key to UTF-8 bytes. The two conversions solve different problems.

Put each public type in its own file under `com.example.checkout`. The record checks the ID and numeric ranges at construction time, including when Jackson reconstructs it. Range checks alone do not enforce the three-field contract: Jackson can supply zero for an omitted primitive component. On whichever record the adapter deserializes, mark each component required with `@JsonProperty(value = "...", required = true)`, using its persisted name, and test that a fixture missing each field fails to decode.

```java
package com.example.checkout;

public record CartSummary(long cartId, int itemCount, long subtotalCents) {

    public CartSummary {
        if (cartId <= 0 || itemCount < 0 || subtotalCents < 0) {
            throw new IllegalArgumentException("Invalid cart summary");
        }
    }
}
```

Boot supplies the `StringRedisTemplate` and, with the JSON starter, a Jackson 3 `JsonMapper`. Inject both into the adapter. Jackson may inherit application-wide naming or other mapping settings, so pin the field names that belong to the storage contract with `@JsonProperty`. Jackson 3 puts the mapper in `tools.jackson.*`; the annotations remain in `com.fasterxml.jackson.annotation`.

```java
package com.example.checkout;

import java.time.Duration;
import java.util.Optional;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Repository;

import tools.jackson.core.JacksonException;
import tools.jackson.databind.json.JsonMapper;

@Repository
public class RedisCartSummaryStore {

    private static final Duration TTL = Duration.ofMinutes(10);
    private static final String KEY_PREFIX = "checkout:cart-summary:v1:";

    private final StringRedisTemplate redis;
    private final JsonMapper json;

    public RedisCartSummaryStore(StringRedisTemplate redis, JsonMapper json) {
        this.redis = redis;
        this.json = json;
    }

    public void save(CartSummary summary) {
        final String payload;
        try {
            payload = json.writeValueAsString(summary);
        } catch (JacksonException exception) {
            throw new IllegalStateException(
                    "Cannot encode cart summary " + summary.cartId(), exception);
        }

        redis.opsForValue().set(key(summary.cartId()), payload, TTL); // One SET with expiry.
    }

    public Optional<CartSummary> find(long cartId) {
        String payload = redis.opsForValue().get(key(cartId));
        if (payload == null) {
            return Optional.empty(); // Redis answered: the key is absent.
        }

        final CartSummary summary;
        try {
            summary = json.readValue(payload, CartSummary.class);
        } catch (JacksonException exception) {
            throw new IllegalStateException(
                    "Cannot decode cart summary " + cartId, exception);
        }
        if (summary == null || summary.cartId() != cartId) {
            throw new IllegalStateException(
                    "Cart summary payload does not match key for " + cartId);
        }
        return Optional.of(summary);
    }

    private static String key(long cartId) {
        if (cartId <= 0) {
            throw new IllegalArgumentException("Cart ID must be positive");
        }
        return KEY_PREFIX + cartId;
    }
}
```

To pin the JSON field names on `CartSummary` itself, import `com.fasterxml.jackson.annotation.JsonProperty` and annotate its three components with `@JsonProperty("cartId")`, `@JsonProperty("itemCount")`, and `@JsonProperty("subtotalCents")`, respectively. The adapter then needs no change. The following `StoredCartSummary` is a separate option; its annotations apply only if the adapter uses it for both serialization and deserialization.

```java
package com.example.checkout;

import com.fasterxml.jackson.annotation.JsonProperty;

public record StoredCartSummary(
        @JsonProperty("cartId") long cartId,
        @JsonProperty("itemCount") int itemCount,
        @JsonProperty("subtotalCents") long subtotalCents) {

    public StoredCartSummary {
        if (cartId <= 0 || itemCount < 0 || subtotalCents < 0) {
            throw new IllegalArgumentException("Invalid stored cart summary");
        }
    }

    public static StoredCartSummary from(CartSummary summary) {
        return new StoredCartSummary(
                summary.cartId(), summary.itemCount(), summary.subtotalCents());
    }

    public CartSummary toCartSummary() {
        return new CartSummary(cartId, itemCount, subtotalCents);
    }
}
```

Alternatively, keep the application record and use `StoredCartSummary` as the persisted shape. This version is useful when the application model and wire format change at different rates. In `save`, pass `StoredCartSummary.from(summary)` to `writeValueAsString`; in `find`, deserialize `StoredCartSummary.class`, validate the result, and return `Optional.of(stored.toCartSummary())`. A dedicated record pins names but does not freeze all mapper behavior; a fixture test that decodes old JSON and checks newly written field names is still worthwhile.

```mermaid
flowchart TD
    A["Preview request"] --> B["GET by cart ID"]
    B --> C["Absent key"]
    B --> D["JSON text"]
    B --> E["Redis access failure"]
    C --> F["Empty result"]
    D --> G["Decode and check cart ID"]
    G --> H["Cart summary"]
    G --> I["Storage contract failure"]
```

1. **Preview request → GET by cart ID** calls `find`, which validates the ID, builds the versioned key, and looks it up.
2. **GET by cart ID (not pipelined or queued) → Absent key → Empty result** returns `Optional.empty()` when Redis answers that the key does not exist. Do not use this adapter inside a pipeline or queued Redis transaction: the immediate `GET` return can be `null` before the command result is available.
3. **GET by cart ID → JSON text → Decode and check cart ID** reconstructs the record and verifies that it belongs to the requested key.
4. **Decode and check cart ID → Cart summary** returns a present `Optional` when the payload is usable.
5. **Decode and check cart ID → Storage contract failure** raises an error if the payload cannot be decoded, is JSON `null`, or disagrees with the key. None of those cases is a normal miss.
6. **GET by cart ID → Redis access failure** lets the connection, timeout, or command error reach the caller. The adapter does not choose whether checkout should fall back to the database.

**Key points**
- `StringRedisTemplate` handles UTF-8; Jackson handles the JSON shape.
- The adapter distinguishes a miss, invalid stored data, and a failed Redis call.
- Give an incompatible storage format a new key version, not just a new Java class.

## Under the Hood

Start with `redis.opsForValue().set(key, payload, TTL)`. The `opsForValue()` call selects the template’s string-value operations. It does not talk to Redis. The call to `set` is the point where the operation goes through serialization, connection handling, and command execution.

### What Boot builds at startup

For the default Lettuce setup, Boot’s Redis auto-configuration makes a `LettuceConnectionFactory` available as a `RedisConnectionFactory`. That interface is the template’s way to obtain a Spring `RedisConnection`. Application code does not create a Redis client or TCP socket for every preview.

Boot builds `StringRedisTemplate` with the connection factory. The template configures string serializers so a Java key such as `checkout:cart-summary:v1:42` becomes the same UTF-8 byte sequence that `redis-cli` sends for that key. Its value operations use the same encoding for the JSON payload. Merely creating the template bean is not proof that Redis accepts commands. A native connection can be established lazily when needed.

### What runs for one write

```mermaid
sequenceDiagram
    participant Store as Cart store
    participant Ops as Value ops
    participant Tpl as Redis template
    participant Conn as Spring RedisConnection
    participant Driver as Native Lettuce client
    participant R as Redis
    Store->>Ops: Set key, JSON and TTL
    Ops->>Ops: Encode key and value
    Ops->>Tpl: Execute callback
    Tpl->>Tpl: Get connection via RedisConnectionUtils
    Tpl->>Conn: Run callback (setEx)
    Conn->>Driver: Delegate SETEX
    Driver->>R: Send SETEX key 600 value
    R->>R: Replace value and expiry
    R-->>Driver: Reply OK
    Driver-->>Conn: Complete command
    Conn-->>Tpl: Return from callback
    Tpl->>Tpl: Release connection
    Tpl-->>Ops: Return from execute
    Ops-->>Store: Finish save
```

1. **Cart store → Value ops** passes a Java key, JSON text, and a `Duration` to the implementation of `ValueOperations`, `DefaultValueOperations`.
2. **Value ops → Value ops** converts the key and JSON to byte arrays with the template’s serializers. Jackson has already produced the JSON on the calling thread.
3. **Value ops → Redis template** hands execution to `RedisTemplate` through a `RedisCallback`. The callback represents the command to run with a Spring Redis connection.
4. **Redis template → Redis template** obtains the Spring connection through `RedisConnectionUtils` and the connection factory. **Redis template → Spring RedisConnection → Native Lettuce client** runs the callback: it invokes `setEx` with 600 seconds (a whole-second `Duration` does not take the `pSetEx` path), and the Lettuce-backed connection delegates to the native client.
5. **Native Lettuce client → Redis** sends `SETEX` with the key, 600 seconds, and the value over the native connection. Lettuce uses Netty event-loop threads for network I/O; the thread calling the imperative template waits for the result.
6. **Redis → Redis** replaces the string and sets its expiry as part of the same command. Redis maintains expiry metadata for the key; it does not create a sleeping application thread or a separate timer task for each preview.
7. **Redis → Native Lettuce client** returns `OK` when the command succeeds. An error or a lost reply takes a different path.
8. **Native Lettuce client → Spring RedisConnection → Redis template** completes the native command, lets the waiting invocation resume, and returns from the callback.
9. **Redis template → Redis template** releases the Spring connection through `RedisConnectionUtils`. **Redis template → Value ops** then returns from `execute`. For an ordinary operation using Lettuce’s default shared native connection, release does not close the shared socket after each command.
10. **Value ops → Cart store** returns from the `set` call. The adapter’s `save` method finishes without another command to attach a TTL.

The read follows the same connection path in reverse for the data: `GET` sends the serialized key; Redis replies with the stored bytes or absence; the template decodes a present value to a Java `String`; the adapter asks Jackson for a `CartSummary`. Redis does not deserialize JSON, run record validation, or check the cart ID.

The default shared native Lettuce connection allows ordinary commands from multiple callers to be in flight on one socket. Each caller may have its own Spring connection wrapper and wait independently for a response. Sharing the socket saves connection setup; it does not remove network latency or increase Redis’s capacity to process commands. Do not pass a Spring `RedisConnection` to another thread. Share the configured template and let it manage the connection lifecycle.

### See It Yourself

Start a disposable Redis instance with Docker Compose. Keep the host port bound to the loopback interface for the local exercise.

```yaml
services:
  redis:
    image: redis:8
    ports:
      - "127.0.0.1:6379:6379"
```

```bash
docker compose up -d redis
docker compose exec redis redis-cli MONITOR
```

With the application running, call `save(new CartSummary(42, 3, 2599))` and then `find(42)` from an integration test or debugger. In `MONITOR`, look for a `SETEX` with `600` and a later `GET` for `checkout:cart-summary:v1:42`. Set breakpoints in `RedisTemplate.execute` and `LettuceConnectionFactory.getConnection` to step from the application call into connection acquisition. Use `MONITOR` only on the disposable instance: it streams command traffic, including values, and adds work to the server.

From another terminal, inspect the entry and its remaining lifetime:

```bash
docker compose exec redis redis-cli GET checkout:cart-summary:v1:42
docker compose exec redis redis-cli TTL checkout:cart-summary:v1:42
```

`GET` lets you check the stored JSON. `TTL` reports the remaining lifetime in whole seconds, `-1` if the key exists without expiry, or `-2` if it is absent. The countdown is not a fixed expected output: it depends on how long you spend in the debugger.

**Key points**
- Boot builds the template and connection factory; each application call supplies the actual command and data.
- The imperative caller waits while Lettuce handles network I/O on event-loop threads.
- The TTL belongs to Redis and is part of the same write as the value.

## Design for Production Failures

The most consequential bug in this adapter is not using the wrong TTL length. It is writing the value and attaching the TTL in separate commands. A process exit, connection failure, or timeout between those commands can leave an entry with no expiry. An ordinary `SET` without expiry also clears the previous TTL, so the bug can affect an existing key that was correctly configured.

```java
package com.example.checkout;

import java.time.Duration;

import org.springframework.data.redis.core.StringRedisTemplate;

public class SplitExpiryWriter {

    private final StringRedisTemplate redis;

    public SplitExpiryWriter(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public void write(String key, String payload) {
        redis.opsForValue().set(key, payload); // Replaces the value and clears the old TTL.
        redis.expire(key, Duration.ofMinutes(10)); // Redis may never receive this command.
    }
}
```

The correct version sends the value and its lifetime together, as the store does. This is **atomic** at the command boundary: another Redis command cannot observe this particular `SET` after the value was installed but before its expiry was attached.

```java
package com.example.checkout;

import java.time.Duration;

import org.springframework.data.redis.core.StringRedisTemplate;

public class SingleCommandExpiryWriter {

    private final StringRedisTemplate redis;

    public SingleCommandExpiryWriter(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public void write(String key, String payload) {
        redis.opsForValue().set(key, payload, Duration.ofMinutes(10)); // One command.
    }
}
```

```mermaid
flowchart TD
    A["Write preview"] --> B["Split SET and EXPIRE"]
    A --> C["SET with expiry"]
    B --> D["Gap between commands"]
    D --> E["Key can have no expiry"]
    C --> F["Value and expiry installed together"]
    F --> G["Reply can still be lost"]
```

1. **Write preview → Split SET and EXPIRE** runs two independent operations. The first replaces the value without an expiry.
2. **Split SET and EXPIRE → Gap between commands** leaves time for another client to read or overwrite the key, or for the writer to stop.
3. **Gap between commands → Key can have no expiry** occurs when `EXPIRE` never reaches Redis after `SET` succeeds.
4. **Write preview → SET with expiry → Value and expiry installed together** eliminates that gap by doing both things in one Redis command.
5. **Value and expiry installed together → Reply can still be lost** separates the server’s action from what the caller knows. A client timeout does not prove that the server skipped the write.

### Bound the cost of slow Redis

When Redis answers quickly, an imperative lookup occupies a request thread for a short time. When replies arrive slowly, more requests wait at once. If the service then falls back to the database on every timeout, the database gets extra traffic precisely when the checkout service has fewer resources to spare. Virtual threads can reduce the cost of blocked Java threads; they do not make Redis or the database process more commands.

Catch a Redis access failure at the point that owns the request deadline and the fallback policy. Record it separately from ordinary misses. If the database has spare capacity and time remains, it may be reasonable to fetch the preview there. If the preview is optional and the budget is gone, omit it instead. Never derive an order total from an unavailable preview.

Track command latency alongside timeouts, misses, and decoding failures. An increase in misses with low Redis latency suggests a different problem from an increase in timeouts. A spike in decoding failures after a release is a reason to check the shared storage format, not to raise the Redis timeout. Avoid tagging metrics with cart IDs; use a small, fixed set of outcome names.

### Handle retries and writers deliberately

If a `SET` times out, it may already have succeeded. Retrying the same bytes resets the TTL if the retry succeeds. It may also overwrite a newer preview that arrived between attempts. Even without retries, two callers can read different database snapshots and write them in the opposite order. A single-command write prevents the missing-expiry bug; it does not order independent updates by database version.

A ten-minute TTL limits how long a given write can survive without being replaced. It does not bound staleness relative to the database when a writer can repeatedly publish an old snapshot. If the preview is for display, a later refresh may be enough. If the operation requires the latest subtotal, read the authoritative data rather than relying on the preview.

### Keep values small and format changes reversible

A value travels across the network, occupies Redis memory, and is parsed on read. Store the fields the preview needs rather than serializing the full cart and its product objects. Whole-value replacement is a good fit for a short record; it gets expensive when the only way to change one field is to rewrite a large document.

For an incompatible format change, write to `checkout:cart-summary:v2:` and let `v1` entries expire. Old and new deployments can coexist without parsing each other’s values. The trade-off is temporary duplication and a colder cache for the new deployment. Before rollout, verify that the source database can handle the additional fills.

**Key points**
- Use a single `SET` with expiry rather than `SET` followed by `EXPIRE`.
- A timeout leaves the write outcome uncertain; a retry can overwrite fresher data.
- Budget fallback traffic and measure Redis failures separately from normal misses.

## What Spring Data Redis Is NOT

```mermaid
flowchart LR
    A["Spring Data Redis"] --> B["Explicit Redis operations"]
    A --> C["No automatic caching"]
    A --> D["No cross-store commit"]
    A --> E["No automatic object compatibility"]
```

1. **Spring Data Redis → Explicit Redis operations** means the application chooses the operation, key, value, and expiry; the template converts those choices into commands.
2. **Spring Data Redis → No automatic caching** means calling an application method does not automatically store or reuse its result merely because a Redis template exists.
3. **Spring Data Redis → No cross-store commit** means using one Java service to write Redis and a database does not make their writes succeed or fail together.
4. **Spring Data Redis → No automatic object compatibility** means a serializer can produce bytes from an object without guaranteeing a future release can decode those bytes.

### Not a method-result policy

The adapter makes Redis operations explicit. It does not decide whether a service call should read Redis first, whether an empty result is reusable, or when a database update should invalidate a preview. Spring’s cache abstraction can apply a method-result policy when you configure it, but that is a different decision from choosing how to issue a Redis command. Use the template directly when the key and operation are part of the design you need to express.

### Not a transaction across Redis and PostgreSQL

A database transaction groups database changes so they can commit or roll back together. A Redis `SET` in the same service method is not automatically part of that database transaction. If you publish a new preview before the database commits and the transaction later rolls back, Redis can show a cart state that never committed. Publishing after commit avoids publishing rolled-back state, but the Redis write can still fail after the database succeeds. Treat the two outcomes separately and keep the database authoritative.

### Not an object format you can ignore

A plain `RedisTemplate` uses Java serialization by default unless configured otherwise. Java serialization encodes objects in a Java-specific binary form; making it the default for shared text keys or for a rolling deployment ties other readers to Java serialization details. Deserializing untrusted Java-serialized input is also unsafe. Using JSON makes inspection and cross-language access easier, not compatibility automatic. Field names, required fields, validation rules, and numeric units still form a contract.

**Key points**
- A Redis client API and a method-result cache policy solve different problems.
- A Redis write is not rolled back when a database transaction rolls back.
- A serializer encodes data; it does not design or maintain your storage contract.

## Putting It All Together

For this checkout flow, put the decision about fallbacks in the service that serves previews. On a hit, return the stored summary. On a normal miss, ask the database for a fresh snapshot if there is enough time, and attempt to store it with a TTL. On a Redis access error, apply the request’s deadline and capacity policy before attempting that same database read. Checkout itself still calculates the payable amount from authoritative data.

```mermaid
flowchart TD
    A["Preview request"] --> B["Read Redis preview"]
    B --> C["Usable hit"]
    B --> D["Normal miss"]
    B --> E["Redis access failure"]
    B --> K["Storage contract failure"]
    K --> L["Report separately; apply caller policy"]
    D --> G["Check fallback budget"]
    E --> G
    G -->|Budget permits| F["Load database snapshot"]
    G -->|Budget exhausted| H["Omit preview"]
    F --> I["Return fresh preview"]
    F --> J["Best-effort SET with expiry"]
```

1. **Preview request → Read Redis preview** invokes the adapter with the cart ID.
2. **Read Redis preview → Usable hit** returns a decoded, validated summary without querying the database for this preview.
3. **Read Redis preview → Normal miss → Check fallback budget** handles an absent key by checking whether authoritative state can be read within the request deadline.
4. **Read Redis preview → Redis access failure → Check fallback budget** records the access failure and checks whether the request still has time and the database can take the extra work. A storage contract failure is handled separately and should be visible to operators.
5. **Check fallback budget → Load database snapshot** uses the fallback when it is affordable; **Check fallback budget → Omit preview** skips an optional display feature when it is not.
6. **Load database snapshot → Return fresh preview** uses the successful database read for the response. **Load database snapshot → Best-effort SET with expiry** is the optional refill. Attempt it only when the Redis write budget permits, and do not turn a successful database read into a failed preview just because the refill fails.

Check the contract against Redis, not just a mock of `StringRedisTemplate`. The following local check writes a valid fixture, reads the exact key and field names, and inspects the TTL. It also creates a separate entry without an expiry so you can verify what that failure looks like to an operator.

```bash
docker compose exec redis redis-cli SET checkout:cart-summary:v1:42 \
  '{"cartId":42,"itemCount":3,"subtotalCents":2599}' EX 600
docker compose exec redis redis-cli GET checkout:cart-summary:v1:42
docker compose exec redis redis-cli TTL checkout:cart-summary:v1:42

docker compose exec redis redis-cli SET checkout:cart-summary:v1:43 \
  '{"cartId":43,"itemCount":1,"subtotalCents":499}'
docker compose exec redis redis-cli TTL checkout:cart-summary:v1:43
docker compose exec redis redis-cli DEL checkout:cart-summary:v1:42 \
  checkout:cart-summary:v1:43
```

The first `TTL` should report a remaining lifetime if you check before expiry. The second should report `-1` because that fixture was written without expiry. In an application integration test, reverse the check as well: write with `save`, then inspect the raw Redis value and verify a positive TTL no greater than 600 seconds. Delete the key and verify that `find` returns empty. Store invalid JSON and verify that `find` fails rather than reporting a miss. Those cases check the contract at the boundaries most likely to break during a deployment.

**Key points**
- Keep key naming, encoding, and expiry in the Redis adapter; keep fallback policy with the caller.
- Verify the raw value and TTL against Redis to catch mistakes that a template mock cannot see.
- Use the preview to save work, never as proof of the amount a customer should pay.
