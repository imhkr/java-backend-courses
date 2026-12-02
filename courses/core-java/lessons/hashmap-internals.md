# HashMap Internals

At checkout, your Java service loads 12,000 prices for one sales region. It keeps them in a list. Every time it prices a cart line, it walks that list until it finds the right SKU, the identifier for a product. A SKU near the end costs almost as much to find as one that is missing.

You replace the list scan with a `HashMap` from SKU to price in cents. The service does more work up front: it builds the map once from the price feed. In return, each cart line can go directly to the small part of the map where its price should be.

Then a product import normalizes a SKU after inserting it. The normalization changes a field used to decide whether two keys are equal. Now the map can still contain the price, but a lookup using even the original key object can miss it. The entry did not vanish; the lookup is following a different route.

That is the useful question to ask about a `HashMap`: how does it choose where to look, and what has to stay true for that choice to work? The answer explains both the speed of the checkout lookup and why the import broke it.

**A `HashMap` stores key–value mappings by using a number derived from each key, called a hash, to select a bucket, then checking key equality within that bucket.**

## From a Scan to a Lookup

A bucket is a slot in an internal array. It can hold no entries, one entry, or several entries. The map uses the hash to select one slot rather than searching the entire array. It then checks the entries in that slot to decide whether the requested key is present.

A key's `hashCode()` returns an `int`. A `HashMap` transforms that number before selecting a bucket; call the result the *spread hash*. A *collision* occurs when two distinct keys land in the same bucket. That can happen even when their spread hashes differ: a limited number of buckets must accommodate many more possible hash values.

```mermaid
flowchart TD
    SKU["Requested SKU"] --> HASH["Spread hash"]
    HASH --> BUCKET["Selected bucket"]
    BUCKET --> EMPTY["Empty slot: no mapping"]
    BUCKET --> CHECK["Occupied slot: check candidates"]
    CHECK --> MATCH["Matching key: return price"]
    CHECK --> MISS["No matching key: no mapping"]
```
1. `Requested SKU` is the key passed to `get`. The lookup starts with this key, not with a scan of the price feed.
2. `Spread hash` is calculated from the SKU's `hashCode()` and used to reach `Selected bucket`.
3. `Empty slot: no mapping` ends the search immediately. A correctly stored matching key cannot be in a different bucket.
4. `Occupied slot: check candidates` looks at entries in that bucket. The map checks the stored hash before testing whether a candidate key matches.
5. `Matching key: return price` is the successful path. `No matching key: no mapping` covers a bucket that contains entries, but none for the requested SKU.

For keys to work, an equal pair must have the same `hashCode()`. Otherwise, the lookup can take a different route or reject an entry before it checks equality. The reverse is not required: equal hash codes do not make keys equal. That is why a collision is normal and not, by itself, a correctness problem.

For a well-distributed set of hashes, `get` and `put` take expected constant time with respect to the number of mappings. That is not a promise that the entire call costs the same for every key. Computing a key's hash and comparing keys can have their own costs. Inserting can also trigger a resize, which is more expensive than an ordinary insertion. Spread that occasional work over a sequence of inserts and you get *amortized* cost: the average cost per insert over the sequence.

The list is still the simpler design if you look up one price in a tiny feed. Building an index pays off when you reuse it enough to justify the extra memory and setup work. The checkout service does that by reusing the same index across many carts.

**Key points**
- A hash selects a bucket; it does not prove that a key matches.
- Equal keys must have equal hash codes; distinct keys may collide.
- Hash distribution, key cost, and resize work all affect lookup or insertion cost.

## Building the Price Index

Use a concrete key that expresses what makes a price unique. In this example, each index belongs to one sales region, so the SKU alone is sufficient. If one index holds multiple regions, the key must include the region as well. A missing part of the key causes replacement, not a collision the map can resolve.

The price feed in this example is ordered from oldest to newest. A later row for the same SKU should replace the earlier price. A `HashMap` stores at most one mapping for an equal key; it does not append a second value. The record `Sku` supplies equality and hashing based on its `String` component, which does not change after the key is constructed.

```mermaid
flowchart TD
    FEED["Price feed"] --> BUILD["Build price index"]
    BUILD --> FIRST["New SKU: add mapping"]
    BUILD --> REPEAT["Equal SKU: replace price"]
    FIRST --> INDEX["Completed price index"]
    REPEAT --> INDEX
    INDEX --> CART["Cart line: look up SKU"]
```
1. `Price feed` provides rows with a `Sku` and a price in cents, in the order the service should apply them.
2. `Build price index` creates the map and submits each row with `put`.
3. `New SKU: add mapping` records a key that was not already present. `Equal SKU: replace price` changes the value for an existing key without adding a mapping.
4. `Completed price index` contains the last price seen for each SKU. Both insert and replacement paths contribute to that result.
5. `Cart line: look up SKU` reads the finished index. A new `Sku` instance with the same text finds the existing mapping.

`HashMap.newHashMap` takes the expected number of *mappings*. That is easier to use for a bulk load than the `HashMap(int)` constructor, whose argument specifies an initial bucket capacity rather than how many mappings fit before the map grows. Here, the number of rows bounds the number of distinct SKUs. If the feed has many duplicates, that upper bound can allocate more buckets than you need.

```java
package com.example.collections;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.NoSuchElementException;

public final class PriceIndex {
    public record Sku(String text) {}

    public record PriceRow(Sku sku, long cents) {}

    private final Map<Sku, Long> centsBySku;

    public PriceIndex(List<PriceRow> rows) {
        centsBySku = HashMap.newHashMap(rows.size());
        for (PriceRow row : rows) {
            centsBySku.put(row.sku(), row.cents()); // The last equal SKU wins.
        }
    }

    public long centsFor(Sku sku) {
        Long cents = centsBySku.get(sku);
        if (cents == null) {
            throw new NoSuchElementException("No price for " + sku);
        }
        return cents;
    }

    public static void main(String[] args) {
        var index = new PriceIndex(List.of(
                new PriceRow(new Sku("MUG-12"), 1_299),
                new PriceRow(new Sku("MUG-12"), 1_099),
                new PriceRow(new Sku("TEA-04"), 499)));

        System.out.println(index.centsFor(new Sku("MUG-12")));
    }
}
```

This prints `1099`. The lookup key is not the object that was inserted. It works because the two `Sku` instances compare equal and produce the same hash code. A missing price throws instead of quietly becoming zero, which could charge a customer the wrong amount.

A `HashMap` permits a `null` key and `null` values. In a map that permits explicit null values, `get(key) == null` cannot tell you whether a key is missing or mapped to `null`; `containsKey(key)` can. Here, `PriceRow` supplies a primitive `long`, and the only write path boxes that number into a non-null `Long`. A null lookup result therefore means there is no price.

**Key points**
- Choose a key that includes every field needed to identify a mapping.
- `put` for an equal key replaces the value without increasing the size.
- Use `HashMap.newHashMap(expectedMappings)` when you can estimate the number of distinct keys.

## Under the Hood

The following trace describes OpenJDK 25. The `Map` contract describes observable behavior such as key matching. The array layout, thresholds, and helper methods explain how this implementation provides that behavior; they are not promises made by every `Map` implementation.

### From `new HashMap<>()` to the First Mapping

Construction creates the map object and records its *load factor*, the ratio used to decide how full the array may get before growing. The default is `0.75`. It does not allocate the bucket array yet. This lets a map that stays empty avoid paying for an array, and it lets the constructor record a capacity hint without immediately allocating it.

On `put`, `HashMap.hash` computes a spread hash from the key. For a non-null key, it takes the original hash `h` and computes `h ^ (h >>> 16)`. The unsigned shift brings high bits down into the low half of the `int`, and XOR combines them with the low bits already there. For a null key, `HashMap.hash` returns zero. This mixing helps when keys vary mainly in high bits, but it cannot make identical hash codes distinct.

`put` passes the spread hash, key, and value to `HashMap.putVal`. On the first insertion into a default map, `putVal` calls `resize` to allocate a table of 16 buckets and set a resize threshold of 12. The *threshold* is a count of mappings. In the ordinary size-driven path, an insertion of a new key triggers growth when the new size exceeds that count. Replacing an existing value does not count as an insertion.

```mermaid
sequenceDiagram
    participant App as Caller
    participant Map as HashMap
    participant Key as SKU key
    participant Tab as Bucket array
    App->>Map: put key and price
    Map->>Key: hashCode
    Key-->>Map: original hash
    Map->>Map: spread hash then putVal
    Map->>Map: resize on first put
    Map->>Tab: install node at index
    Map-->>App: null for new key
    App->>Map: get with equal key
    Map->>Map: enter getNode and check table
    Map->>Key: hashCode on lookup key
    Key-->>Map: original hash
    Map->>Map: spread hash and compute bucket index
    Map->>Tab: read node at index
    Tab-->>Map: stored node
    Map->>Key: equals with stored key
    Key-->>Map: true
    Map-->>App: stored price
```
1. `Caller` sends `put key and price` to `HashMap`. `HashMap` asks `SKU key` for its `hashCode`, and the key returns the `original hash`.
2. `HashMap` spreads the hash and enters `putVal`. In this first-insert path, it calls `resize` to create the `Bucket array`.
3. `HashMap` computes the index and installs a node there. It returns `null for new key` to `Caller` because there was no old value to return.
4. `Caller` sends `get with equal key` using a different `SKU key` instance. The lookup key returns the same original hash because it represents the same SKU.
5. `HashMap` enters `getNode`, which computes the spread hash and uses it to read the same index in `Bucket array`. The array yields the `stored node`, which carries the spread hash from insertion.
6. The stored and computed hashes match, but the key references differ. `HashMap` calls `equals` on the lookup `SKU key` with the stored key as the argument. The comparison returns `true`, so `HashMap` returns the `stored price` to `Caller`.

The bucket array is a `HashMap.Node<K,V>[]`. An ordinary node stores the spread hash, a key reference, a value reference, and a reference to the next node in the bucket. The bucket count is a power of two. With a capacity of 16, `capacity - 1` is binary `1111`, so `(capacity - 1) & hash` keeps just the four low bits and produces an index from 0 through 15. Spreading high bits downward helps those bits affect the choice.

If the selected slot is occupied, `putVal` first checks the head node. It checks the stored spread hash for equality before accepting either the same key reference or a successful `equals` comparison. If the head does not match, it delegates to tree insertion for a tree bucket or walks the linked nodes of an ordinary bucket. For an existing key, `putVal` returns the old value and changes the value in the existing node; it does not substitute the incoming key object for the stored key. Otherwise it adds a node and increments the size.

`getNode` uses the same index and tests the head first. If necessary, it searches the tree or walks the rest of the linked nodes. A stored hash mismatch lets it skip the key comparison for that node. The node's saved hash is why mutating a key can break lookup even when its new hash happens to select the old bucket: the full spread hash must match before the identity shortcut can help.

### Growth Splits Buckets

Suppose a default map grows from 16 buckets to 32. The old index used the four low bits; the new index uses five. The only new bit is the one represented by the old capacity, `16`. For a node previously at index `3`, `(hash & 16) == 0` means it stays at `3`; otherwise it moves to `19`. The same rule works for every old bucket.

`resize` allocates a larger array and walks the old one. It puts single nodes in their new slots and divides ordinary linked buckets into two groups using the saved hash bit. A tree bucket supplies its own split operation. This is redistribution, not a fresh call to `key.hashCode()` for each existing entry. It does not repair keys whose hashes have changed since insertion.

The split saves hash computation but still costs work: the resizing thread scans the old array and visits its entries. It can hold two arrays during the move. A map that grows on a request thread charges that work to the request that triggered it. There is no background thread that performs the resize for you.

### Long Buckets Can Become Trees

A bucket that uses a linked chain must check candidates one at a time. `HashMap` can replace that chain with `HashMap.TreeNode` entries organized as a *red-black tree*, a binary search tree that uses balancing rules to keep its height bounded. The table still points to a bucket, and the tree entries retain links used for traversing entries.

In the ordinary linked insertion path, adding a ninth distinct entry to a bucket calls `treeifyBin`. If the table has fewer than 64 slots, `treeifyBin` resizes instead. At a small capacity, more index bits may separate keys that currently share a bucket. At a capacity of at least 64, the method can convert the chain to a tree. When a tree bucket splits during a resize, a resulting group of six or fewer entries becomes an ordinary linked bucket again.

The tree orders entries primarily by spread hash. When hashes tie, key comparison can help direct the search if the key type supplies a suitable natural order, the order defined by `Comparable`. A balanced tree does not guarantee that every lookup follows just one branch. For equal hashes and keys that cannot be ordered to guide the search, lookup can search both subtrees. Treeification is a fallback for crowded buckets, not a substitute for useful key hashes.

### See It Yourself

Run the following program under a debugger with OpenJDK 25 sources attached. Set breakpoints in `java.util.HashMap.resize` and `java.util.HashMap.treeifyBin`. Restrict the breakpoints to calls from this program, or enable them after entering `main`; library code uses maps too.

```java
package com.example.collections;

import java.util.HashMap;

public final class BucketTrace {
    private record SameHashKey(int id) {
        @Override
        public int hashCode() {
            return 7; // Distinct keys all go to the same bucket.
        }
    }

    public static void main(String[] args) {
        var growing = new HashMap<Integer, Integer>();
        for (int id = 0; id < 13; id++) {
            growing.put(id, id);
        }

        var crowded = new HashMap<SameHashKey, Integer>(64);
        for (int id = 0; id < 9; id++) {
            crowded.put(new SameHashKey(id), id);
        }

        System.out.println(growing.size());
        System.out.println(crowded.get(new SameHashKey(8)));
    }
}
```

For `growing`, watch `table` go from `null` to length 16 on the first insertion and from length 16 to 32 on the thirteenth. For `crowded`, watch the table allocate 64 slots on the first insertion. On the ninth insertion, step through `treeifyBin` and inspect `table[7]` after the method returns: the bucket now starts with a `TreeNode`. The program prints `13` and then `8`. The constant hash demonstrates collisions on purpose; it is not a pattern to copy into a production key.

**Key points**
- `putVal` and `getNode` use the spread hash and a power-of-two bucket mask.
- A node caches the hash from insertion; resize redistributes entries using that cached hash.
- All this work runs on the calling thread, including array allocation and tree conversion.
- Tree buckets improve many collision cases without guaranteeing logarithmic lookup for every key type.

## How It Fails in Production

The most misleading failure is an entry you can see when traversing a map but cannot retrieve with `get`. Start by checking whether a key changed after insertion. For a key stored in a map, the state used by both `equals` and `hashCode` must remain stable. Stability matters for the entire time the key is present, not just during the call to `put`.

```mermaid
flowchart TD
    RAW["Unnormalized SKU"] --> BAD["Insert mutable key first"]
    BAD --> MUTATE["Change key text"]
    MUTATE --> STALE["Stored hash no longer matches"]
    STALE --> MISS["Lookup misses existing entry"]
    RAW --> FIX["Normalize before creating key"]
    FIX --> PUT["Insert stable key"]
    PUT --> GET["Equal lookup key finds price"]
```
1. `Unnormalized SKU` is the text supplied by an import. The two branches differ in when that text becomes part of a stored key.
2. `Insert mutable key first` saves the key reference and its current spread hash in a node.
3. `Change key text` updates the state used to compute the hash but does not update the node. `Stored hash no longer matches` leaves the entry indexed by its old hash.
4. `Lookup misses existing entry` is the result for this example: the changed key cannot match the saved hash, even if the lookup uses the same object.
5. `Normalize before creating key` turns external text into the intended identifier before the map sees it.
6. `Insert stable key` saves a key with no changing equality state. `Equal lookup key finds price` uses the same normalization rule and searches for the same identity.

Here is the wrong version. The change from `"mug-12"` to `"MUG-12"` changes the string's hash. The record holds a `StringBuilder`, so the record's component reference is fixed but the text used by equality is not.

```java
package com.example.collections;

import java.util.HashMap;
import java.util.Map;

public final class MutableSkuFailure {
    private record MutableSku(StringBuilder text) {
        @Override
        public boolean equals(Object other) {
            return other instanceof MutableSku sku
                    && text.toString().contentEquals(sku.text());
        }

        @Override
        public int hashCode() {
            return text.toString().hashCode();
        }
    }

    public static void main(String[] args) {
        var key = new MutableSku(new StringBuilder("mug-12"));
        Map<MutableSku, Long> prices = new HashMap<>();
        prices.put(key, 1_099L);

        key.text().replace(0, key.text().length(), "MUG-12"); // Changes the hash.
        System.out.println(prices.get(key));
        System.out.println(prices.size());
    }
}
```

The program prints `null` and then `1`. The entry still consumes memory, and a resize does not make it reachable again by the changed key. If later imports keep writing keys that become unreachable in this way, you can get a growing map alongside a rising count of missed prices.

Create the key from normalized immutable text instead. Only normalize if the domain says those input forms mean the same thing. Here, the feed defines SKUs as case-insensitive ASCII identifiers, and spaces around a raw SKU are not part of the identifier. `Locale.ROOT` keeps the case conversion independent of the machine's default language settings.

```java
package com.example.collections;

import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

public final class StableSkuLookup {
    private record CanonicalSku(String text) {
        private CanonicalSku {
            text = text.strip().toUpperCase(Locale.ROOT); // Canonicalize once.
        }
    }

    public static void main(String[] args) {
        Map<CanonicalSku, Long> prices = new HashMap<>();
        prices.put(new CanonicalSku(" mug-12 "), 1_099L);
        System.out.println(prices.get(new CanonicalSku("MUG-12")));
    }
}
```

This prints `1099`. If a product really changes identity, updating the price index means removing the old key and inserting the new key, not editing the key already in the map.

The other production failure is latency during bulk loading. Under load, building or growing a map on every request repeats array allocations, node allocations, and hash computation across requests. Those allocations add work for the garbage collector, which reclaims unused objects. Load the feed once per refresh rather than once per cart if the business can tolerate a snapshot, a complete view of the prices from a single refresh.

Pre-size from a credible estimate of the distinct keys, not from the largest feed you could theoretically receive. A huge estimate can spend memory on empty slots, and a full traversal of a nonempty `HashMap` costs time proportional to its capacity plus its size: traversal must step over empty slots as well as visit entries. If a once-large map shrinks drastically, removals do not shrink the backing array. Rebuilding a sparsely populated index can be worthwhile when memory or traversal cost shows up in measurements.

**Key points**
- Keep every field used by `equals` or `hashCode` stable while the key is stored.
- Normalize an identifier before creating its key, and apply the same rule on lookup.
- Build reusable indexes off the request path when the update model allows it.
- Size for expected distinct keys; empty buckets cost memory and traversal time.

## What HashMap Is NOT

```mermaid
flowchart TD
    NEED["Required behavior"] --> ORDER["Order matters"]
    NEED --> SHARED["Shared in-place updates"]
    NEED --> CACHE["Bounded or expiring entries"]
    ORDER --> ORDERED["Choose an ordered map"]
    SHARED --> CONCURRENT["Choose concurrency controls"]
    CACHE --> POLICY["Choose a cache with a policy"]
```
1. `Required behavior` is the contract your caller needs beyond retrieving a value for a key.
2. `Order matters` leads to `Choose an ordered map` because a plain `HashMap` does not specify traversal order.
3. `Shared in-place updates` leads to `Choose concurrency controls` because map operations on live shared state must be coordinated.
4. `Bounded or expiring entries` leads to `Choose a cache with a policy` because mapping storage alone does not decide when to discard an entry.

### An Ordered Map

A `HashMap` does not guarantee insertion order, sorted order, or that the order you observe today will survive a resize. Do not use the first entry to mean the earliest product or build a test that depends on incidental iteration order. Use a `LinkedHashMap` when insertion order is part of the result, or a `TreeMap` when traversal must follow key order. Those are different contracts, not settings you enable on `HashMap`.

### A Concurrent Map

A `HashMap` does not coordinate accesses by multiple threads. A thread that replaces a value while another reads it still needs coordination, even though replacement does not change the size. A built-once map can support concurrent reads if it is safely published, meaning readers have a Java memory-model guarantee that they can see the completed construction. Do not mutate that map after publishing it.

For shared per-key updates, use a type that supplies the needed atomic operation, one that competing updates cannot split into an interleaved read and write. `ConcurrentHashMap.merge` can combine a count for one SKU without wrapping separate `get` and `put` calls in your own lock. The wrong version below would still lose increments with a concurrent map, because the compound operation is the problem.

```java
package com.example.collections;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

public final class SkuCounters {
    public static void incrementWrong(Map<String, Long> counts, String sku) {
        counts.put(sku, counts.getOrDefault(sku, 0L) + 1L); // Two reads can see one old count.
    }

    public static void incrementRight(ConcurrentHashMap<String, Long> counts, String sku) {
        counts.merge(sku, 1L, Long::sum); // One atomic update for this SKU.
    }
}
```

If two threads both read `4` in `incrementWrong`, both can write `5` when the intended result is `6`. The atomic update in `incrementRight` fixes that single-key race. It is not a transaction across multiple keys, and a concurrent map is unnecessary if all you need is to publish a completed read-only index.

### A Cache With Eviction

A cache holds data that can be discarded and recovered from a source. An eviction policy decides which entries to discard under a constraint, such as a maximum size, and an expiry policy can make entries unusable after a time limit. A `HashMap` supplies neither policy. As long as the map is reachable and the mappings remain in it, it retains references to its keys and values. If you put every SKU ever seen into a long-lived map, old prices will not expire merely because no one requests them.

**Key points**
- Use another collection when iteration order is part of the contract.
- Coordinate shared mutation; a sequence of individually safe calls is not automatically atomic.
- Bound or expire cached data explicitly; a `HashMap` does not remove unused entries on its own.

## Putting It All Together

The checkout service needs a price index for a complete feed, not a map that the request path continuously patches. Build a replacement index on the feed-refresh path. Publish it only after construction, and have each checkout operation take one reference to it. That way, a cart can use a single set of prices even if a refresh completes halfway through pricing its lines.

```mermaid
flowchart LR
    FEED["Complete feed"] --> BUILD["Build replacement index"]
    BUILD --> PUBLISH["Publish index reference"]
    PUBLISH --> READ["Capture index for cart"]
    READ --> LOOKUP["Look up each line price"]
```
1. `Complete feed` supplies the rows for one refresh. Readers cannot see a partially loaded region because the replacement index stays private until all its rows have been applied.
2. `Build replacement index` populates a private map with stable keys. The current index remains available while the replacement is built.
3. `Publish index reference` makes the completed replacement visible in a single write. Requests that already captured the previous reference can keep using it.
4. `Capture index for cart` reads the current reference once, before iterating over the cart.
5. `Look up each line price` uses that same index for every SKU, so a mid-cart publication cannot mix prices from two feeds.

The `PriceIndex` already hides its map and offers no mutation methods. A `volatile` reference is enough for this publication pattern: a write to it makes the earlier construction writes visible to readers that observe the new reference. It does not make mutations of an already-published map safe. Assume refreshes are serialized by the caller; otherwise an older refresh that finishes late could overwrite a newer one.

```java
package com.example.collections;

import java.util.List;

import com.example.collections.PriceIndex.PriceRow;
import com.example.collections.PriceIndex.Sku;

public final class CheckoutPricing {
    private volatile PriceIndex current;

    public CheckoutPricing(List<PriceRow> initialFeed) {
        current = new PriceIndex(initialFeed);
    }

    public void refresh(List<PriceRow> completeFeed) {
        current = new PriceIndex(completeFeed); // Publish only after the build succeeds.
    }

    public long totalCents(List<Sku> cart) {
        PriceIndex snapshot = current; // One feed version for the entire cart.
        long total = 0;
        for (Sku sku : cart) {
            total = Math.addExact(total, snapshot.centsFor(sku));
        }
        return total;
    }
}
```

The trade-off is peak memory during refresh. The old and new indexes can both be live, and a long-running checkout can keep the old one reachable for longer. In return, checkout threads neither build bucket arrays nor wait for the feed to load. If the replacement build throws, the assignment never happens and the last complete index remains in service. Monitor the age of that index as well as refresh failures; otherwise a system that keeps answering can hide a stalled feed.

When you investigate a price miss, check key identity and canonicalization before changing capacity. When you investigate a latency spike, separate lookup cost from build and resize cost. Those are different failures, and the bucket model tells you where to look for each.

**Key points**
- Build with stable keys, a realistic mapping estimate, and a deliberate duplicate policy.
- Publish a complete replacement and capture it once per operation that needs a consistent view.
- Budget for overlapping indexes during refresh, and monitor how stale the published feed can become.
