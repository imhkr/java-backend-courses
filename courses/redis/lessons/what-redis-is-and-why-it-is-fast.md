# What Redis Is and Why It Is Fast

Your Java order service shows the shipping option a customer picked: `standard` or `express`. The service already saved that choice in PostgreSQL, the database it trusts to keep the order. Now the checkout page asks for the same choice several times as the customer moves between steps.

Every read goes back to PostgreSQL. That is a sensible starting point: there is one copy to reason about, and PostgreSQL can serve frequently read data from memory too. But when checkout gets busy, even these small reads compete for database connections with requests that create and update orders.

You try keeping a second copy of the shipping choice in Redis. The first request that needs the value reads it from PostgreSQL and saves a copy under the name `checkout:42:shipping-option`. Later requests can ask Redis for that exact name. This second copy is a *cache*: the service can discard it and rebuild it from the trusted copy.

The change gives repeated reads a shorter path, but it also adds a server and another network call. If Redis has no copy, the request still needs PostgreSQL. To decide whether the trade is worthwhile, you need to know what Redis does for a read, what it skips, and where the request can still wait.

**Redis is a data server that keeps its working data in memory and lets clients read or change values by sending commands over a connection.**

## The Work a Redis Read Avoids

A *key* is the name a client uses to find a value. In `checkout:42:shipping-option`, `checkout` names the part of the application, `42` identifies the order, and `shipping-option` says what the value represents. Redis treats the entire key as one name. The colons help people read it; they do not create folders or tell Redis how to search.

A *value* is the data stored under that name. For this lesson, the value is a Redis string, which can hold a sequence of bytes. The Java application interprets those bytes as text such as `express`. Redis does not need an order class, a shipping table, or a rule about which shipping options are valid. Those rules still belong to the application and its trusted database.

```mermaid
flowchart LR
    A["Checkout service"] --> B["Redis lookup"]
    B -->|"copy found"| C["Return shipping option"]
    B -->|"copy missing"| D["Read PostgreSQL"]
    D --> E["Save a Redis copy"]
    E --> C
```

1. **Checkout service** requests the shipping option from **Redis lookup** using the exact key for the order.
2. If the copy is found, **Return shipping option** uses the Redis value without spending a PostgreSQL connection on that read.
3. If the copy is missing, **Read PostgreSQL** retrieves the trusted value. A missing copy does not mean that the order is missing.
4. **Save a Redis copy** stores the value for a later request. **Return shipping option** uses the value already read from PostgreSQL; it does not need to read it back from Redis.

For a `GET`, Redis looks up the name in a *hash table*: a structure that turns a key into a number used to locate candidate entries, then checks for the exact key. Redis does not walk every stored key to answer this command. The published time complexity of `GET` is constant, written `O(1)`. Here that describes the lookup as the number of stored keys grows. It does not promise that a large reply takes the same time to send as a small one.

Compare that with what your application asks of PostgreSQL. A database query can select columns, apply conditions, and read data according to transaction visibility rules. A simple indexed query may already be fast, and the pages it needs may already be in memory. Redis is attractive here not because PostgreSQL always reads from disk, but because the application can replace a particular query with a smaller request: return the bytes under this name.

The shorter path only pays off when enough lookups find a copy. A *hit* means Redis had the requested copy; a *miss* means it did not. If nearly every order is read only once, most requests now pay for a Redis lookup, the original database read, and a Redis write. Start with a repeated read you can identify in workload measurements, not with a rule that every query needs a cache.

**Key points**
- An exact key names one value; punctuation in the key does not create a hierarchy.
- `GET` finds a value without scanning the keyspace, the set of stored keys.
- A hit avoids the database read; a miss adds work to the original path.

## Try One Read from Java

Start a disposable Redis 8 server using Docker Compose. The `127.0.0.1` binding exposes the published port only on the host’s loopback address, which is enough for a Java application running on the same machine. This example does not configure authentication or provide a durable deployment. Keep it local and use sample data.

```yaml
# compose.yml
services:
  redis:
    image: redis:8
    ports:
      - "127.0.0.1:6379:6379"
```

```bash
docker compose up -d
docker compose exec redis redis-cli PING
docker compose exec redis redis-cli SET checkout:42:shipping-option express
docker compose exec redis redis-cli GET checkout:42:shipping-option
docker compose exec redis redis-cli GET checkout:99:shipping-option
```

`PING` returns `PONG` when the server can answer the command. `SET` returns `OK`; it creates the key or replaces the existing value. The first `GET` returns `express`. On a fresh instance, the second `GET` has no value to return. That is different from a key whose value is an empty string.

In an existing Java 25 Spring Boot application that already has its parent or dependency management configured, add the Redis starter if it is not present. The starter brings in Spring Data Redis and Lettuce. Lettuce is the *client library*: it handles the connection and translates Java calls into Redis commands.

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-data-redis</artifactId>
</dependency>
```

Point the application at the Compose service’s published port. Spring Boot reads the connection settings from `application.yml` and can supply a `StringRedisTemplate`, a Spring Data Redis helper for operations on string keys and values. The one-second setting below limits how long the client waits for Redis commands in this demonstration; it is not a recommendation for a checkout latency budget.

```yaml
# application.yml
spring:
  data:
    redis:
      host: 127.0.0.1
      port: 6379
      timeout: 1s
```

Place this component under the application’s component-scan root, such as `com.example`. Constructor injection means Spring supplies the configured template when it creates the component. The component exposes the read and write explicitly so you can see which calls reach Redis.

```java
package com.example.checkout;

import java.util.Optional;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

@Component
public class CheckoutShippingStore {

    private final StringRedisTemplate redis;

    public CheckoutShippingStore(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public Optional<String> findCopiedOption(long orderId) {
        String value = redis.opsForValue().get(keyFor(orderId));
        return Optional.ofNullable(value); // A missing key is not an empty string.
    }

    public void copyOption(long orderId, String option) {
        redis.opsForValue().set(keyFor(orderId), option); // Writes the Redis copy only.
    }

    private static String keyFor(long orderId) {
        return "checkout:" + orderId + ":shipping-option";
    }
}
```

```mermaid
flowchart LR
    A["CheckoutShippingStore"] --> B["StringRedisTemplate"]
    B --> C["Redis server"]
    C -->|"value bytes"| D["Present Optional"]
    C -->|"missing reply"| E["Empty Optional"]
```

1. **CheckoutShippingStore** builds the exact key from the order ID and asks **StringRedisTemplate** for the value.
2. **StringRedisTemplate** encodes the key and uses the configured client connection to send `GET` to **Redis server**.
3. For the **value bytes** reply, the template decodes the bytes into a Java string, and the store wraps that string in a **Present Optional**.
4. For the **missing reply**, the template returns `null`, and the store turns it into an **Empty Optional**. A connection or command failure is an exception, not either of these normal replies.

`Optional` makes absence explicit at the Java boundary. After the shell commands, `findCopiedOption(42)` returns an optional containing `express`, while `findCopiedOption(99)` returns an empty one on the fresh instance. `copyOption` changes Redis only; it does not update PostgreSQL. The sample also does not give the copy a lifetime, so it does not by itself keep it fresh when the order changes.

This component is deliberately not the full checkout service. It does not hide a database read inside `findCopiedOption`, and it does not catch errors and report them as misses. That separation lets the caller tell three cases apart: the copy was found, no copy was present, or the lookup could not complete.

**Key points**
- `StringRedisTemplate` handles string operations; Lettuce handles communication with Redis.
- A missing key, an empty string, and a failed command are different results.
- `SET` writes Redis only; the application still owns database updates and cache freshness.

## Under the Hood

Follow `redis.opsForValue().get(keyFor(orderId))` on a running application. The first distinction is between *configuration time* and *command time*. At application startup, Boot’s Redis configuration can build a `LettuceConnectionFactory` and a `StringRedisTemplate` that uses it. The factory manages access to Lettuce connections. The template holds the key and value serializers, which convert Java strings to bytes and back. Creating the component does not perform a `GET`, and you should not take the mere presence of the bean as proof that Redis is reachable.

Before a command can run, the client needs a TCP connection, an ordered stream of bytes between the two processes. An established connection can carry many commands. Ordinary operations through the default Lettuce connection factory can share a native connection, so obtaining a Spring Data connection for an operation does not imply opening a fresh TCP socket for every lookup. The sequence below assumes that the connection is already established and the key exists.

```mermaid
sequenceDiagram
    participant App as Java caller
    participant Tpl as Redis template
    participant Cli as Lettuce
    participant LoopP as Redis loop
    participant Db as Redis key table
    App->>Tpl: Get shipping key
    Tpl->>Cli: Submit GET with key bytes
    Cli->>LoopP: Send RESP command
    LoopP->>Db: Find exact key
    Db-->>LoopP: Return value bytes
    LoopP-->>Cli: Send RESP reply
    Cli-->>Tpl: Complete the GET
    Tpl-->>App: Return Java string
```

1. **Java caller** constructs the key and invokes **Redis template** on the application thread that is handling this operation.
2. **Redis template** uses its string serializer to encode the key and submits the operation through the Spring Data Redis connection to **Lettuce**.
3. **Lettuce** writes the command using RESP, the Redis serialization protocol, to the connection serviced by **Redis loop**. This puts the command name and key bytes on the wire in a format the server can parse.
4. **Redis loop** parses `GET` and asks **Redis key table** for an exact match in the selected database.
5. **Redis key table** supplies the stored string to **Redis loop**, which can reply without querying PostgreSQL or loading the value from a persistence file.
6. **Redis loop** sends a RESP reply to **Lettuce**. The reply marks the value’s length so the client knows exactly how many data bytes to read.
7. **Lettuce** receives the reply, associates it with the pending command, and completes the operation for **Redis template**.
8. **Redis template** decodes the reply and returns a Java string to **Java caller**. `CheckoutShippingStore` then wraps it in an `Optional`; that wrapper does not cross the network.

### From a Java Call to Bytes

`opsForValue()` selects the template’s operations for string values. It does not send a command by itself. `get(...)` runs the operation through the connection abstraction and passes the serialized key. On this path, the string serializer uses UTF-8, an encoding that translates text to bytes. Redis sees those bytes, not a Java `String` or the `long` from which you built the key.

RESP marks each part of the request. Here is the request for order `42` and a reply containing `express`, represented as Java string literals so the line endings are visible. The shell command above produces the same kind of request; you do not need to build these strings in application code.

```java
String request = "*2\r\n$3\r\nGET\r\n$27\r\ncheckout:42:shipping-option\r\n";
String reply = "$7\r\nexpress\r\n";
```

`*2` says the request contains two elements. `$3` says the next element, `GET`, is three bytes. `$27` says the key is 27 bytes. The reply starts with `$7`, the number of bytes in `express`. The `\r\n` pairs mark protocol boundaries. A missing value has its own protocol representation; it is not a successful reply containing the four letters `null`.

The calling Java thread waits because `StringRedisTemplate` exposes a synchronous API: `get` returns when it has a result or throws an exception. Lettuce uses Netty, a network I/O library, to handle socket activity. Netty’s *event loop* is a thread that handles ready network work for assigned connections. It can read the reply and complete the pending operation while the original application thread is waiting. Efficient socket handling does not turn this call into a nonblocking call for your application.

### From Bytes to a Value and Back

On the server, arriving bytes may hold part of a command, one complete command, or multiple commands. TCP supplies a stream, not command boundaries. Redis buffers incoming bytes and parses them into a complete request before dispatching it. That is why the lengths in RESP matter even for such a small command.

For `GET`, the server uses the key to check the selected database’s in-memory dictionary. It also respects expiration: if the key’s lifetime has already ended, the read treats it as absent. If the key exists and contains a string, Redis prepares the string reply. A key that exists with a value of the wrong data type causes a command error, not a miss.

The Redis server loop coordinates client work. In Redis 8, threads can handle some network I/O, but normal command execution against the keyspace is primarily serialized on the main thread. For a short command like this `GET`, that means the server can do the lookup without coordinating multiple command threads over the same dictionary entry. It also means an expensive command can make other clients wait. Parallel socket handling does not make expensive keyspace work free.

The server buffers the reply for writing to the socket. A ready socket can accept bytes for transmission; it does not mean the Java process has received and decoded them yet. Once Lettuce reads the reply, Spring Data Redis can deserialize it and finish the synchronous call. The difference between “Redis executed the lookup quickly” and “the checkout request got its answer quickly” is everything between these two points, plus any wait before execution began.

### See It Yourself

Run a brief command trace against your local instance. In one terminal, start the monitor. In a second terminal, run the `GET` below or invoke `findCopiedOption(42)` from the Java application. Look for a `GET` with the exact checkout key. Press `Ctrl-C` in the monitor terminal when you are done.

```bash
# Terminal 1
docker compose exec redis redis-cli MONITOR

# Terminal 2
docker compose exec redis redis-cli GET checkout:42:shipping-option
```

`MONITOR` streams commands processed by the server. It shows that the Java method reaches Redis as a small command with a concrete key, not as a database query or Java object. It does not show the full client wait or the reply. It also adds server work and can expose command arguments, so use it here on your disposable instance rather than leaving it running in production.

**Key points**
- Startup builds the client infrastructure; the lookup happens when `get(...)` runs.
- RESP carries command names, key bytes, and replies over a reusable TCP connection.
- Redis normally serializes keyspace commands even when threads help with network I/O.
- A synchronous Java caller waits for the whole client-to-server round trip, not just the lookup.

## Where Fast Reads Get Slow

A *round trip* starts when the client sends a request and ends when it gets the reply. The time your application observes can also include waiting for the client to send, server queueing, and decoding after receipt. A server can finish the dictionary operation quickly while the Java caller still waits for a busy process, a congested network, or a large reply.

```mermaid
flowchart LR
    A["Java caller waits"] --> B["Client sends request"]
    B --> C["Server waits its turn"]
    C --> D["Server executes GET"]
    D --> E["Reply crosses network"]
    E --> F["Java caller resumes"]
```

1. **Java caller waits** after entering the synchronous operation; it cannot use the value yet.
2. **Client sends request** when its connection and network I/O can make progress.
3. **Server waits its turn** if earlier work occupies command execution on the Redis instance. A tiny `GET` can wait behind much more expensive work.
4. **Server executes GET** and looks up the exact key once it can run the command.
5. **Reply crosses network** as the server writes it and the client receives it. Larger values mean more bytes to send and decode.
6. **Java caller resumes** after the reply has been decoded, or receives an exception if the operation fails instead.

### Ask for the Key, Not a List of Keys

Suppose order `42` is already in the request. There is no reason to ask Redis what checkout keys exist to find the shipping option. `KEYS` walks the keyspace looking for matches. A precise-looking pattern does not turn it into the exact lookup that `GET` performs.

```bash
# Wrong: scans the keyspace even though the complete key is known.
docker compose exec redis redis-cli KEYS 'checkout:42:shipping-*'

# Right: reads the one known key without enumerating others.
docker compose exec redis redis-cli GET checkout:42:shipping-option
```

On a laptop with two keys, both commands may feel instant. On a shared server with a much larger keyspace, the first makes unrelated commands wait while Redis searches. Design the naming scheme so the ordinary request can compute its key directly. Do not put discovery work on the checkout path to compensate for a missing naming convention.

### Count Trips as Well as Commands

Imagine an internal checkout dashboard that displays the shipping choices of three known orders. Three separate synchronous `GET` calls wait for three replies in sequence. On the single server from this lesson, `MGET` can fetch several string keys in one request. It still does a lookup for each key and still has to send all the values back. What it saves is two sequential network waits for this three-key example.

```java
package com.example.checkout;

import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

@Component
public class CheckoutShippingBatchReader {

    private final StringRedisTemplate redis;

    public CheckoutShippingBatchReader(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public List<Optional<String>> readOneAtATime() {
        List<Optional<String>> results = new ArrayList<>();
        for (String key : dashboardKeys()) {
            results.add(Optional.ofNullable(redis.opsForValue().get(key))); // Waits on each GET.
        }
        return results;
    }

    public List<Optional<String>> readTogether() {
        List<String> values = redis.opsForValue().multiGet(dashboardKeys()); // One MGET.
        return values.stream().map(Optional::ofNullable).toList();
    }

    private static List<String> dashboardKeys() {
        return List.of(
                "checkout:42:shipping-option",
                "checkout:43:shipping-option",
                "checkout:44:shipping-option");
    }
}
```

The batch result preserves the order of the requested keys. For these ordinary direct calls, a missing value is represented by `null` at its position, which the method turns into an empty optional. Keep batches bounded: replacing three small replies with one small reply is different from asking one command to collect and return thousands of values. The latter can occupy the server for longer and leave a lot of data waiting to be sent.

### Measure the Wait You Care About

Start by measuring Redis call duration in the Java process and separating hits, misses, and failures. Look at the 95th and 99th percentiles, the durations at or below which 95 or 99 percent of observations fall. Averages can hide the slower requests that users notice during a traffic spike. Compare those measurements with the checkout endpoint’s duration and PostgreSQL read volume. A cache that responds quickly but rarely hits may not have improved checkout.

Use the server’s slow log to ask a narrower question: did Redis itself spend a long time executing any command? This command requests up to ten recent entries. It can return none if nothing met the configured recording threshold.

```bash
docker compose exec redis redis-cli SLOWLOG GET 10
```

The slow log measures command execution time, not time spent waiting in the client or transferring the reply. A quiet slow log does not rule out long Redis calls from Java. Check whether you are moving large replies, making several calls in sequence, or waiting on a busy connection before concluding that the cache is healthy.

**Key points**
- Cheap lookups can still wait for expensive work on the same server.
- Use `GET` for a known key; never enumerate keys just to find it.
- A bounded `MGET` trades several waits for one without eliminating per-key work.
- Compare client-side duration with server execution time; they measure different things.

## What Redis Is NOT

Putting a Redis copy in the checkout path creates three separate decisions: where the trusted value lives, whether the copy is worth storing, and how much time a request can spend waiting for it. Answer each one explicitly.

```mermaid
flowchart TD
    A["Proposed checkout change"] --> B["Replace trusted storage"]
    A --> C["Copy every read"]
    A --> D["Ignore remote latency"]
    B --> E["Keep PostgreSQL authoritative"]
    C --> F["Cache repeated lookups"]
    D --> G["Bound Redis waits"]
```

1. **Proposed checkout change** is the decision to add Redis. It does not require changing what counts as the trusted record or putting every read through the new server.
2. **Replace trusted storage** would make the Redis value the only shipping record. **Keep PostgreSQL authoritative** means PostgreSQL remains the trusted source, so the application can rebuild a lost copy.
3. **Copy every read** spends memory and sends extra commands even on values that are never used again. **Cache repeated lookups** means choosing reads that actually reuse the copy.
4. **Ignore remote latency** assumes that data in memory means there is no wait. **Bound Redis waits** means giving the remote operation only the time the checkout request can spare.

### Not the Trusted Database by Default

Redis can persist data to disk, so “in memory” does not mean “can never survive a restart.” But enabling persistence does not make an independent Redis write part of the PostgreSQL transaction that updates the order. If you write to both, one operation can succeed while the other fails. If Redis is just a cache, the service must still be able to recover the shipping option from PostgreSQL.

When checkout changes `express` to `standard`, an old Redis copy does not change by itself. The application must update or remove cached data according to its freshness requirements. If showing an old option would lead to an incorrect charge or fulfillment decision, read the trusted record for that decision until you have designed and tested an appropriate freshness policy.

### Not a Cache for Every Read

Memory is finite, and storing a value costs more than the length of its visible text. Redis also needs space for keys, value representations, and internal structures. If you keep adding copies without a plan to remove them, memory use keeps climbing. Depending on configuration, Redis can remove keys to stay within a limit, or reject writes when it cannot make room. Losing a cache entry must be an ordinary event for the application, not a loss of business data.

Some data does not deserve a copy. If you have a one-off administrative query, a large result rarely opened twice, or a database read that is already cheap enough, Redis may add work without improving the user experience. Cache the compact answer when that is what callers repeatedly ask for; do not cache a full order document just to display one shipping option.

### Not an In-Process Lookup

An in-process lookup runs inside the same Java process, for example against a local `Map`. A Redis lookup crosses a connection and can fail independently of the app and PostgreSQL. Sharing data across service instances is a reason to accept that cost, not a way to remove it.

For an optional copy, pick a command timeout that leaves room for the database read and the rest of the request. The example’s one-second setting could consume the entire budget of a checkout endpoint that is expected to finish faster. A timeout is also not a total endpoint deadline. Set the overall request budget separately and avoid retries that spend the remaining time waiting for the same struggling dependency. If you allow fallback to PostgreSQL, make sure a Redis outage does not release more fallback work than the database can handle.

**Key points**
- Persistence does not make Redis writes part of a PostgreSQL transaction.
- Storing copies costs memory; not every read gets enough reuse to justify it.
- Redis is a remote dependency even when its data is already in memory.

## Putting It All Together

Begin with the repeated shipping-option read. PostgreSQL owns the value, and the checkout service uses a Redis copy only where a short period of staleness is acceptable. The service computes one name, asks for one small value, and checks what happened before it decides whether to use the database.

```mermaid
flowchart LR
    A["Read shipping option"] --> B["Try Redis GET"]
    B -->|"hit"| C["Return shipping option"]
    B -->|"miss"| D["Read trusted value"]
    B -->|"failure"| E["Check fallback capacity"]
    E -->|"capacity available"| D
    E -->|"capacity exhausted"| F["Fail without more load"]
    D --> C
```

1. **Read shipping option** starts with an order ID and a business decision that this read is allowed to use a copy.
2. **Try Redis GET** sends one exact key and waits within the time allowed for the cache lookup.
3. On a **hit**, **Return shipping option** uses the cached value and avoids the PostgreSQL read.
4. On a **miss**, **Read trusted value** gets the current option from PostgreSQL. With Redis available, the service can save a copy for the next request. It then reaches **Return shipping option** using the PostgreSQL result; the response does not need a successful cache write.
5. On a **failure**, **Check fallback capacity** treats the failed command as a dependency problem, not as an ordinary miss. The service checks whether it can afford another database read within the remaining time and load limits.
6. With **capacity available**, **Read trusted value** serves the request from PostgreSQL without waiting on Redis again. **Return shipping option** uses that trusted result.
7. With **capacity exhausted**, **Fail without more load** ends this attempt rather than adding one more database request to a system that cannot serve it in time.

Before keeping the cache, compare the checkout path with and without it under representative traffic. Use a mix of frequently requested and rarely requested orders. Compare request duration and PostgreSQL read volume, not just the Redis `GET` duration. Then stop Redis in the local environment to check that the application distinguishes a failure from a miss. The `CheckoutShippingStore` sample surfaces that failure; the caller must implement the fallback decision rather than assuming the store handles it.

```bash
# Stop the local dependency to exercise the caller's failure path.
docker compose stop redis

# Restore it for another run.
docker compose start redis

# Remove the disposable environment once the exercise is done.
docker compose down
```

Keep the cache when it removes enough work from PostgreSQL or improves checkout latency without creating an outage path you cannot afford. If it does neither, use the simpler database read. Redis is fast here because the command asks for little work over data that is already in memory. Your application gets that benefit only when the whole path, including waits and failures, is better than the one it replaces.

**Key points**
- Start with one measured, repeated read and a small value under a known key.
- Keep hits, misses, and failures distinct so the service can respond appropriately.
- Judge the cache by checkout latency and database load, not by `GET` speed alone.
