# Core Data Structures

An online shop needs to show whether customers can buy the navy mug, which collections it belongs to, and where it ranks among popular products. The Java backend already gets those answers from PostgreSQL, which remains the authority for orders and sellable inventory. The storefront needs a fast way to read copies of those answers.

The first implementation stores one serialized product document in Redis. Serialization means turning an object into bytes. That works for a product page, but updating a stock badge now means reading the document, changing one field in Java, and writing the whole document back. If two workers update different fields at the same time, the later write can erase the earlier one.

The revised implementation stores the product fields in a hash, collection membership in sets, and popularity in a sorted set. A hash lets a worker change one named field. A set answers whether a product belongs to a collection. A sorted set keeps products ordered by a number, so the backend can ask for the top ten without sorting every product in Java.

The change is not about using more Redis features. It is about making each stored value match the question the backend actually asks, and knowing which questions still belong in PostgreSQL.

**A Redis data structure is a value type whose commands let the server read or change the parts of a value that matter to your application.**

## Start With the Question

A Redis key is a name, such as `shop:product:sku-42`. Its value is the data stored under that name. A key holds one value of one type at a time: the colons are a naming convention, not directories. Redis does not infer a type from the name. For the writes in this lesson, the command you choose determines the type when it creates a value: `SET` creates a string, `HSET` creates a hash, and `ZADD` creates a sorted set. Commands such as `COPY` instead preserve an existing value’s type.

An **access pattern** is a question or change your application makes repeatedly. For a whole-value lookup, the access pattern is “give me the entire value.” For collection membership, it is “does this one member exist?” Start with that distinction; the shape of your Java class does not tell you which questions Redis should answer.

```mermaid
flowchart TD
    Q["Storefront question"] --> S["String: whole value or counter"]
    Q --> H["Hash: named fields"]
    Q --> L["List: arrival order"]
    Q --> U["Set: unique membership"]
    Q --> Z["Sorted set: score order"]
```
1. **Storefront question** is the operation you need to support, not the Java object you happen to have.
2. Choose **String: whole value or counter** for a rendered banner you replace in one write or a page-view count you increment. A Redis string stores bytes; numeric commands interpret those bytes as a number.
3. Choose **Hash: named fields** for product metadata when the name, price, and stock badge need independent reads or writes. A field belongs to the hash; it is not a top-level Redis key.
4. Choose **List: arrival order** when values should come out in the order you put them in. A list is a sequence that allows duplicates and supports inserting or removing at either end.
5. Choose **Set: unique membership** when a collection must contain each SKU at most once. A set has no meaningful order; adding an existing member does not add a second copy.
6. Choose **Sorted set: score order** when each unique member has a numeric score and you need to read members in score order. Popularity is the score in this lesson; the SKU is the member.

A serialized document stored as a string is still a good choice if you always read and replace it as a whole. It gives a reader one version of the entire document in one command. A hash is more useful when readers or writers work on individual fields, but two separate reads can observe fields from different updates. If a reader needs a few fields from the same state, it can ask for them together with `HMGET`.

List order and sorted-set order mean different things. A list preserves the position created by your pushes and pops. A sorted set preserves order by score, so changing a score can move a member without adding a duplicate. If distinct members have equal scores, Redis orders them by their member bytes; reading in reverse order reverses that tie order too. Do not treat ties as “first sale wins” unless the application implements that rule explicitly.

**Key points**
- Choose the type for the operation the server should perform, not for the shape of a Java object.
- A key holds one value; a hash field or set member lives inside that value.
- Use a string when reading and replacing the whole value is the right contract.

## Try the Five Types

Use a disposable Redis 8 instance. The following Compose file binds Redis to the local machine and declares no named volume. Docker mounts the image’s `/data` directory on an anonymous volume; use `docker compose down -v` to remove it when you finish. This is an example, not a deployment configuration.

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
```

`PING` checks that Redis can answer a command. Once it returns `PONG`, run the following commands against the fresh instance. Each `redis-cli` invocation sends a command and prints its reply. The expected values in the comments assume you run each example once.

```bash
docker compose exec redis redis-cli SET shop:banner "Free shipping over \$50"
docker compose exec redis redis-cli GET shop:banner
docker compose exec redis redis-cli INCR shop:views:sku-42  # Missing starts at zero; returns 1.

docker compose exec redis redis-cli HSET shop:product:sku-42 name "Navy mug" priceCents 1800 stockBadge in-stock
docker compose exec redis redis-cli HGET shop:product:sku-42 stockBadge  # in-stock
docker compose exec redis redis-cli HMGET shop:product:sku-42 name priceCents

docker compose exec redis redis-cli RPUSH shop:recent-skus sku-42 sku-17
docker compose exec redis redis-cli LPOP shop:recent-skus  # Removes and returns sku-42.
docker compose exec redis redis-cli LRANGE shop:recent-skus 0 4

docker compose exec redis redis-cli SADD shop:collection:giftable sku-42 sku-17 sku-42
docker compose exec redis redis-cli SISMEMBER shop:collection:giftable sku-42  # Returns 1.

docker compose exec redis redis-cli ZADD shop:popular 7 sku-42 12 sku-17
docker compose exec redis redis-cli ZINCRBY shop:popular 2 sku-42  # Score becomes 9.
docker compose exec redis redis-cli ZRANGE shop:popular 0 1 REV WITHSCORES
```

```mermaid
flowchart LR
    C["Redis commands"] --> B["Banner and views"]
    C --> P["Product fields"]
    C --> R["Recent SKU list"]
    C --> G["Giftable set"]
    C --> T["Popularity ranking"]
```
1. **Redis commands** send a key plus any fields, members, scores, or range bounds required by the operation.
2. **Banner and views** uses two string keys. `SET` replaces the banner value; `GET` reads it; `INCR` updates the separate view counter and returns its new value.
3. **Product fields** uses a single hash. `HSET` writes the three named fields, `HGET` reads the badge, and `HMGET` reads the name and price in the requested order.
4. **Recent SKU list** appends two values with `RPUSH`. `LPOP` removes the leftmost value, leaving `sku-17` for `LRANGE` to read without removing it.
5. **Giftable set** adds two unique members even though `sku-42` appears twice in the command. `SISMEMBER` answers one membership question without listing the set.
6. **Popularity ranking** starts `sku-42` at 7 and raises it to 9. `ZRANGE` returns `sku-17` at 12 followed by `sku-42` at 9, because `REV` asks for highest score first and `WITHSCORES` includes each score.

List and sorted-set ranges in these examples use zero-based positions and include both endpoints. `0 4` asks for up to five list elements; `0 1` asks for up to two ranked members. The list example deliberately uses a destructive read to illustrate a pop. For a recent-products display, use `LRANGE`; viewing the page should not consume an entry.

To issue the same commands from Java, add `org.springframework.boot:spring-boot-starter-data-redis` to a Spring Boot application and set the connection in `src/main/resources/application.yml`. `StringRedisTemplate` is Spring Data Redis’s helper for sending commands with string keys and values. This example uses the template directly so the Redis operations stay visible.

```yaml
spring:
  data:
    redis:
      host: localhost
      port: 6379
```

```java
package com.example.storefront;

import java.util.List;
import java.util.Set;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;

@Service
public class StorefrontRedis {

    private static final String POPULAR = "shop:popular";
    private static final String GIFTABLE = "shop:collection:giftable";

    private final StringRedisTemplate redis;

    public StorefrontRedis(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public long recordView(String sku) {
        return redis.opsForValue().increment("shop:views:" + sku);
    }

    public void updateStockBadge(String sku, String badge) {
        redis.opsForHash().put("shop:product:" + sku, "stockBadge", badge);
    }

    public boolean isGiftable(String sku) {
        return Boolean.TRUE.equals(redis.opsForSet().isMember(GIFTABLE, sku));
    }

    public void recordRecentSku(String sku) {
        redis.opsForList().rightPush("shop:recent-skus", sku);
    }

    public List<String> recentSkus() {
        return redis.opsForList().range("shop:recent-skus", -5, -1);
    }

    public void recordPopularity(String sku) {
        redis.opsForZSet().incrementScore(POPULAR, sku, 1);
    }

    public List<String> topTenSkus() {
        Set<String> ranked = redis.opsForZSet().reverseRange(POPULAR, 0, 9);
        return List.copyOf(ranked);
    }
}
```

Negative list positions count back from the right: `-1` is the last element, so `recentSkus()` returns up to five recent entries, oldest first within that slice. The class illustrates the commands, not a storage retention policy. Calling `recordRecentSku()` repeatedly keeps appending even though `recentSkus()` returns only five. The production section shows why the write side needs its own bound.

**Key points**
- `HGET`, `SISMEMBER`, and range commands let the server return just the data you asked for.
- `LPOP` removes an entry; `LRANGE` reads without removing.
- Range limits constrain the reply, not the size of the stored value.

## Under the Hood

Trace `recordPopularity("sku-42")`. The Java line calls `incrementScore` rather than reading the score, adding one locally, and writing it back. That choice moves the calculation to the process that owns the current score. For the small integer scores used here, two successful increments of one raise the score by two. Neither worker needs to know the previous score because Redis applies each increment to the score it holds when the command runs.

In a standard Boot setup using the default Redis client, Lettuce, Boot prepares a `LettuceConnectionFactory` and a `StringRedisTemplate` as application beans. A connection factory supplies Redis connections when operations need them; creating the template does not create any storefront keys. The first `ZINCRBY` for a missing key can create the sorted set. Starting another instance of the Java application does not reinitialize it.

```mermaid
sequenceDiagram
    participant App as Java app
    participant Tpl as Template and sorted-set operations
    participant Conn as Spring Data Redis connection
    participant Let as Lettuce
    participant Srv as Redis
    participant Val as Sorted set
    App->>Tpl: Increment sku-42 by 1
    Tpl->>Conn: Execute ZINCRBY with key and member bytes
    Conn->>Let: Delegate ZINCRBY
    Let->>Srv: Send command on connection
    Srv->>Val: Find and update score
    Val-->>Srv: Resulting score
    Srv-->>Let: Score reply
    Let-->>Conn: Decoded score
    Conn-->>Tpl: Return score
    Tpl-->>App: Return score from incrementScore
```
1. **Java app** calls `incrementScore` on the sorted-set operations for `shop:popular`, with member `sku-42` and increment `1`. It does not fetch a copy of the sorted set.
2. **Template** serializes the key and member as bytes and uses a Spring Data Redis connection obtained through `LettuceConnectionFactory`. The connection delegates the `ZINCRBY` operation to **Lettuce**.
3. **Lettuce** encodes and sends the command using the Redis wire protocol, the format Redis clients and servers use to exchange commands and replies. Lettuce uses Netty event-loop threads for socket I/O; the Java caller using this synchronous template waits for the result.
4. **Redis** parses the command, finds `shop:popular` in the selected database, and checks that it is a sorted set. If the key does not exist, Redis creates the sorted set for this update. If the key holds a different type, Redis returns an error instead of changing it.
5. **Sorted set** finds the member’s old score, or uses zero for a missing member. It adds the increment and updates the member’s place in score order. The resulting score is what **Redis** uses to build the reply.
6. **Redis** sends the score reply to **Lettuce**, which decodes it and completes the pending operation. The reply is a score, not the ranking.
7. **Template** returns the decoded score to **Java app**. `recordPopularity` ignores that return value, but it still waits for the command to finish.

Redis separates a value’s logical type from its **encoding**, the layout used to store that value in memory. The client always sees a sorted set, whether Redis stores it in a compact listpack or in a dictionary paired with a skip list. A listpack packs entries together in a compact sequence of bytes. A dictionary finds a member by its name. A skip list maintains score order using links that skip over groups of entries, so finding a position does not require walking every member from the beginning.

Compact storage avoids allocating separate objects for every entry. The cost is that finding a member in the compact sequence can require scanning entries. The dictionary and skip list cost extra memory, but split the work: the dictionary finds the member, and the skip list gives Redis an ordered structure to update and traverse. Redis chooses the encoding based on the value’s characteristics and configuration. The Java code does not change when the encoding changes.

Hashes also have compact and hash-table encodings. A hash table uses a hash of a field name to find where its value is stored. That makes a large hash useful for targeted lookups, but does not make reading the whole thing cheap. `HGET` can return one small field; `HGETALL` still has to visit and return every field and value. The difference in requested work matters more to the caller than which encoding Redis chose for a small example.

For ordinary commands like these, Redis executes the data operation on its main thread. Network I/O can be configured separately, but that does not make two `ZINCRBY` executions run concurrently on the same Redis server. No other command can slip between the score lookup and update inside one `ZINCRBY`. Another client’s command can run between two separate calls, even if one Java thread issues both. This is the boundary that makes the increment safe from lost updates and leaves a client-side read-then-write vulnerable to them.

### See It Yourself

```bash
docker compose exec redis redis-cli TYPE shop:popular
docker compose exec redis redis-cli OBJECT ENCODING shop:popular
docker compose exec redis redis-cli ZINCRBY shop:popular 1 sku-42
docker compose exec redis redis-cli ZSCORE shop:popular sku-42
docker compose exec redis redis-cli ZRANGE shop:popular 0 1 REV WITHSCORES
```

`TYPE` reports `zset`. `OBJECT ENCODING` shows the actual storage layout for the value on this server. After the earlier seed commands, the increment brings `sku-42` from 9 to 10. `ZSCORE` reads that one member’s score, and `ZRANGE` shows that it still ranks after `sku-17` at 12. The commands let you distinguish three things: the contract you chose, the layout Redis chose, and the data that changed.

**Key points**
- The Java application builds client infrastructure at startup; Redis creates the value when a write needs it.
- The logical type is stable even when Redis changes the in-memory encoding.
- One `ZINCRBY` is indivisible with respect to other commands; a sequence of client calls is not.

## Keep Work Bounded

Small sample data makes almost every command look cheap. In production, a hot key is one many requests target, and a large value is one with many members, fields, or bytes. A ranking can be both: many product-page requests read the same ranking while a worker keeps adding members. The risk depends on how much of that value each call asks Redis to process and send.

```mermaid
flowchart TD
    R["Storefront read"] --> A["Read the full ranking"]
    R --> B["Read the top ten"]
    A --> C["Work grows with the ranking"]
    B --> D["Reply capped at ten members"]
```
1. **Storefront read** needs ten product IDs for a widget, regardless of how many SKUs have a score.
2. **Read the full ranking** asks Redis for every member. Slicing the result in Java cannot undo the work Redis has already done or the bytes already sent.
3. **Work grows with the ranking** because Redis has more entries to traverse and encode, the connection carries a larger reply, and Java has more data to decode and hold.
4. **Read the top ten** asks Redis for positions zero through nine in descending score order.
5. **Reply capped at ten members** limits the number of returned entries and the work of sending and decoding those entries. A bound on count is not a bound on bytes unless member lengths are bounded too.

```bash
# Wrong for a ten-item widget: -1 requests the last rank.
docker compose exec redis redis-cli ZRANGE shop:popular 0 -1 REV

# Right: return at most ten members and omit scores the widget does not use.
docker compose exec redis redis-cli ZRANGE shop:popular 0 9 REV
```

The same reasoning applies to fields and membership. Use `HMGET` when you need two known fields, not `HGETALL` followed by discarding the others. Use `SISMEMBER` for a yes-or-no answer, not `SMEMBERS` followed by a Java search. A large reply costs time on the server and on the connection. Other requests can wait while Redis executes an expensive command, even if they use unrelated keys.

Bound the stored value separately. If the recent-SKU list is meant to contain only the latest 100 entries, trim it when you append. The following example uses a Redis transaction: `MULTI` queues commands on one connection, and `EXEC` runs the queued commands without another client’s command interleaving. Use the same `redis-cli` session for all four lines.

```text
MULTI
RPUSH shop:recent-skus sku-88
LTRIM shop:recent-skus -100 -1
EXEC
```

`RPUSH` adds the SKU to the right; `LTRIM` keeps the last 100 positions. Inside the transaction, another client cannot see the list between those operations. Redis transactions do not roll back earlier successful commands if a queued command fails during execution, so check the execution replies. Do not add a transaction just because you have two unrelated writes; use it when the intermediate state matters.

The score update has a different pitfall: it is easy to rebuild a server operation as a race in Java or a shell. If two workers both read 9 and write 10, one vote disappears. Use the numeric operation that Redis already provides.

```bash
# Wrong: a separate read and write can erase another worker's increment.
score=$(docker compose exec -T redis redis-cli --raw ZSCORE shop:popular sku-42)
docker compose exec -T redis redis-cli ZADD shop:popular "$((score + 1))" sku-42

# Right: Redis reads and increments the current score in one command.
docker compose exec -T redis redis-cli ZINCRBY shop:popular 1 sku-42
```

An indivisible increment does not make it safe to retry blindly. If the client times out waiting for the reply, the server may already have applied it. Resending the command can count the same event twice. That may be acceptable for approximate popularity, but not for money or inventory. Also, sorted-set scores are double-precision numbers, not arbitrary-precision integers. If the ordering needs exact arithmetic beyond what those scores can represent, a sorted set is the wrong authority for that arithmetic.

**Key points**
- Bound both the number of returned items and the size of the value you keep.
- Use a native Redis increment instead of reading and rewriting a numeric value.
- A timed-out write has an unknown outcome from the client’s point of view.

## What Redis Data Structures Are NOT

```mermaid
flowchart LR
    K["Redis value"] --> S["Explicit type contract"]
    K --> I["Explicit secondary lookup"]
    K --> D["Explicit delivery guarantees"]
```
1. **Redis value** answers questions supported by its commands. It does not infer other requirements from the object or event you stored.
2. **Explicit type contract** means the producers and consumers of a key must agree on its Redis type. The server enforces command compatibility, not the application’s intended schema.
3. **Explicit secondary lookup** means that a lookup by something other than the product key needs a structure of its own, or a query against the authoritative database.
4. **Explicit delivery guarantees** means deciding what happens when a consumer fails after taking work. The choice of a list alone does not answer that question.

### Not a Typed Java Object

A Redis hash does not enforce that `priceCents` is an integer or that `stockBadge` is a recognized status. It stores field names and values; the application owns their meaning and validation. A command that expects a hash will fail if a previous deployment stored a string at the same key.

```bash
docker compose exec redis redis-cli SET shop:product:v1:sku-42 '{"stockBadge":"in-stock"}'
docker compose exec redis redis-cli HGET shop:product:v1:sku-42 stockBadge  # WRONGTYPE.

docker compose exec redis redis-cli HSET shop:product:v2:sku-42 stockBadge in-stock
docker compose exec redis redis-cli HGET shop:product:v2:sku-42 stockBadge
```

The version suffix in the key namespace separates the two representations during a migration. Changing a shared key in place can break old application instances while a deployment rolls through. In particular, `SET` replaces an existing value even if it was not a string. A writer that uses the wrong command can therefore destroy a hash rather than receive a type error.

### Not a Query Engine for Your Objects

Putting `stockBadge` in every product hash does not create a way to query all in-stock products efficiently from those hashes. If you need a lookup by badge, you can maintain a separate set of matching SKU members. This is a secondary lookup: it finds products by an attribute rather than by their main key.

```bash
docker compose exec redis redis-cli SADD shop:in-stock sku-42
docker compose exec redis redis-cli SISMEMBER shop:in-stock sku-42
docker compose exec redis redis-cli SREM shop:in-stock sku-42
```

The set costs memory and another write when a badge changes. If one update succeeds and the other fails, the membership and the hash can disagree. If the business needs flexible filtering or must read the current sellable quantity, query PostgreSQL rather than adding a new Redis set for every possible question.

### Not a Reliable Job Queue by Itself

A list can display recent items and can distribute simple work, but `LPOP` removes an item before Java processes it. If a worker crashes after the pop and before it stores the result, Redis has no pending entry for that item. A reliable delivery design needs an acknowledgement, a way for the worker to confirm processing, and a recovery path for work that was taken but never acknowledged. Redis Streams can provide pending-entry tracking for that kind of design; a plain list pop does not.

**Key points**
- Agree on key types across deployments; use a new namespace when the representation changes.
- A secondary lookup buys a targeted read at the cost of another value to maintain.
- Removing work from a list is not the same as confirming that the work finished.

## Putting It All Together

Suppose a shopper opens the storefront and adds the navy mug to their cart. The page reads a banner, shows the mug’s name and badge, and renders a top-ten widget. The backend may use the Redis badge to tell the shopper what to expect, but checkout still checks PostgreSQL before accepting an order. A quick copy of “in stock” is not evidence that the last mug is still available.

```mermaid
flowchart TD
    P["Storefront page"] --> C["Read display data from Redis"]
    C --> D["Render banner, product, and ranking"]
    D --> O["Submit checkout"]
    O --> A["Validate inventory in PostgreSQL"]
    A --> B["Refresh Redis display data after commit"]
```
1. **Storefront page** asks for display data: a banner, selected product fields, and ten ranked SKUs. It does not ask for a dump of all stored products.
2. **Read display data from Redis** uses `GET`, `HMGET`, and a bounded `ZRANGE`. If the page needs to check collection membership, it uses `SISMEMBER`.
3. **Render banner, product, and ranking** presents a quick view of the shop. Treating these values as display data allows the page to tolerate a missing ranking or an older badge without changing what the shop can sell.
4. **Submit checkout** starts a separate business operation. It does not use the badge or the view counter to decide whether to accept the order.
5. **Validate inventory in PostgreSQL** uses the authoritative inventory data and commits the business change there if the purchase can proceed. A commit is the database accepting the transaction’s changes.
6. **Refresh Redis display data after commit** publishes the changed badge as a separate operation. If the refresh fails, the display may be stale, but the database’s decision still stands. The application needs a way to refresh the copy later if freshness matters.

```bash
docker compose exec redis redis-cli GET shop:banner
docker compose exec redis redis-cli HMGET shop:product:sku-42 name stockBadge
docker compose exec redis redis-cli SISMEMBER shop:collection:giftable sku-42
docker compose exec redis redis-cli ZRANGE shop:popular 0 9 REV

# Publish the badge only after the authoritative inventory change commits.
docker compose exec redis redis-cli HSET shop:product:sku-42 stockBadge sold-out
```

Notice what this design does not require: one Redis value containing the banner, every product, every collection, and the complete ranking. Each key has a clear purpose and a small set of commands. The tradeoff is that several Redis reads are not one snapshot. A popularity score can change between the product lookup and the ranking lookup. That is fine for this page. If two pieces of data must always agree, put the read boundary where that agreement can be enforced rather than assuming separate Redis commands provide it.

Before adding a key, write down the question it serves, the command that answers it, and the maximum size of the value and reply. Then decide what the application does if the key is missing. An empty optional ranking is harmless; a missing stock badge does not mean there are zero mugs. Those distinctions make the key useful in production, not just convenient to populate in a demo.

**Key points**
- Match each Redis key to a concrete question and a bounded read.
- Keep checkout decisions in the authoritative database, not in display data.
- Define what missing or stale Redis data means before the application encounters it.
