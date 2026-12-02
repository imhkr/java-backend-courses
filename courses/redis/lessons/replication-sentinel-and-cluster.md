# Replication, Sentinel and Cluster

Your Java catalog service runs on four application instances, but all four share one Redis server. When that server restarts, every cache lookup fails at once. The application falls back to PostgreSQL, and a database that normally sees a small fraction of catalog traffic suddenly sees almost all of it.

You add a second Redis server as a replica, a server that copies the first server’s data. Now there is another copy of the catalog cache. But when the first server stops, the application still sends requests to its old address. Having another copy did not tell the application where to go.

You add Redis Sentinel, a separate process that monitors Redis servers and coordinates switching the application to a replica when the primary fails. The application can now find the replacement. Months later, the whole catalog no longer fits comfortably on one machine. Sentinel can replace that machine, but it cannot spread the catalog across several machines.

You move to Redis Cluster, which divides the keyspace—the set of possible keys—into partitions served by different primaries. The catalog now fits across several machines, but a command that deletes two related keys can fail if those keys belong to different partitions. The topology has changed what your application can ask Redis to do.

**Replication copies Redis data, Sentinel coordinates failover for one unpartitioned primary, and Redis Cluster partitions keys across primaries and coordinates failover within those partitions.**

## Which Problem Are You Solving?

A *primary* accepts writes. A *replica* follows a primary’s changes and can serve reads if the client sends reads to it. Replication is asynchronous: a successful write reply from the primary does not mean a replica has processed that write. Reading from a replica can therefore return an older value, and promoting a replica—making it the new primary—can lose changes that never reached it.

*Failover* is the process of replacing an unavailable primary and getting clients to use its replacement. Sentinel handles that job for an unpartitioned Redis deployment: one writable primary owns the entire keyspace. Sentinel does not forward application commands. A Sentinel-aware client asks Sentinel which Redis server is primary, then connects to that server directly.

A *shard* is a portion of the keyspace served by a primary and, if configured, its replicas. Redis Cluster assigns each key to one of 16,384 numbered *hash slots*. Each assigned slot has one primary owner in a stable topology. A cluster with full slot assignment has an owner for every slot. A cluster-aware client routes commands to those owners. Adding a replica creates another copy of a shard; adding a primary creates capacity only after it receives slots.

```mermaid
flowchart TD
    Problem["What is the constraint?"]
    Copy["Need another copy"]
    Switch["Need automatic replacement"]
    Capacity["Need more than one primary"]
    Replication["Replication"]
    Sentinel["Replication with Sentinel"]
    Cluster["Redis Cluster"]
    Problem --> Copy
    Problem --> Switch
    Problem --> Capacity
    Copy --> Replication
    Switch --> Sentinel
    Capacity --> Cluster
```

1. **What is the constraint?** separates the need for another copy, automatic replacement, and more writable capacity. Solving one does not automatically solve the others.
2. **Need another copy** leads to **Replication**. The replica holds a copy of the primary’s data, but replication alone neither promotes it nor tells applications to switch.
3. **Need automatic replacement** leads to **Replication with Sentinel** when a single primary can still handle the dataset and write load. Sentinel coordinates promotion and exposes the new primary’s address.
4. **Need more than one primary** leads to **Redis Cluster**. Primaries own different slots, so their memory and write capacity serve different keys. Replicas protect individual shards, not the entire cluster.

Start with the resource that is actually exhausted. If a 12 GiB catalog comfortably fits on one Redis host but maintenance creates outages, sharding introduces routing and key-design constraints without solving anything Sentinel cannot already address. If the dataset or write traffic no longer fits, adding replicas does not distribute writes: every replica still follows the primary’s write stream.

Cluster assigns a single popular key to one slot and one writable primary. With the primary-only reads used in this lesson, moving the slot moves the key’s traffic rather than splitting it. A client can spread reads across replicas if stale reads are acceptable, but writes still go to one primary. Distinguish a hot key from high traffic spread across many keys before choosing a topology.

**Key points**
- Replication provides another copy, not a failover decision or a zero-loss guarantee.
- Sentinel replaces one writable primary; it does not divide the keyspace.
- Cluster distributes keys across primaries; it does not split one key’s writes across primaries.

## Wire the Java Catalog to Redis

Catalog entries are disposable copies of PostgreSQL data. The Java service uses Spring Data Redis’s `StringRedisTemplate`, which sends Redis commands using string keys and values. Both deployments use the same Java code. What changes is how the underlying client, Lettuce, finds the server that should receive each command.

```mermaid
flowchart LR
    Catalog["CatalogCache"]
    Template["StringRedisTemplate"]
    Lettuce["Lettuce"]
    Sentinel["Sentinel"]
    Primary["Discovered primary"]
    Slots["Cluster slot map"]
    Owner["Slot owner"]
    Catalog --> Template
    Template --> Lettuce
    Lettuce --> Sentinel
    Sentinel --> Primary
    Lettuce --> Primary
    Lettuce --> Slots
    Slots --> Owner
    Lettuce --> Owner
```

1. **CatalogCache** calls **StringRedisTemplate** with a key and a command. The template uses the Spring Data Redis connection backed by **Lettuce**.
2. In Sentinel mode, **Lettuce** asks **Sentinel** where the named primary is. The arrow from **Sentinel** to **Discovered primary** represents an address, not forwarded traffic.
3. **Lettuce** connects to the **Discovered primary** and sends application commands directly.
4. In Cluster mode, **Lettuce** uses a **Cluster slot map**. That map identifies the **Slot owner** for the command’s key.
5. **Lettuce** sends the command to the **Slot owner**. This route is an alternative to the Sentinel route, not an additional hop.

Add the Redis starter to a Maven project that already uses Spring Boot dependency management:

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-data-redis</artifactId>
</dependency>
```

Use `application.yml` with separate profiles. The Sentinel addresses are discovery endpoints. The Cluster addresses are *seeds*: initial nodes the client uses to discover the topology, not a fixed list of nodes it will ever contact. The hostnames below stand for real endpoints in your environment. Activate exactly one of these profiles.

```yaml
spring:
  data:
    redis:
      connect-timeout: 250ms
      timeout: 300ms
---
spring:
  config:
    activate:
      on-profile: redis-sentinel
  data:
    redis:
      sentinel:
        master: catalog
        nodes:
          - sentinel-a.example.internal:26379
          - sentinel-b.example.internal:26379
          - sentinel-c.example.internal:26379
---
spring:
  config:
    activate:
      on-profile: redis-cluster
  data:
    redis:
      cluster:
        nodes:
          - redis-a.example.internal:6379
          - redis-b.example.internal:6379
          - redis-c.example.internal:6379
```

`catalog` is the name Sentinel monitors; it must match the deployment’s configuration. The timeouts are examples, not failover targets. Size them against the application request budget. A connection attempt and a command can each consume time, and an endpoint that is reachable may still be unable to serve the command during failover. This example omits credentials and transport encryption; configure both for the endpoints your application actually contacts.

Suppose updating a product invalidates both its display card and its price. On an unpartitioned primary, `redis.delete(List.of(...))` sends one `DEL`. In Cluster mode with Lettuce, the collection delete is split into separate commands if the keys span slots, so the deletes are not atomic as a group. A raw `DEL` carrying both keys would get `CROSSSLOT` in that case. Without a hash tag, Redis hashes the entire key, including `catalog:`; a shared prefix does not guarantee a shared slot.

```java
package com.example.catalog;

import java.util.List;
import org.springframework.data.redis.core.StringRedisTemplate;

public final class UnpartitionedCatalogInvalidator {

    private final StringRedisTemplate redis;

    public UnpartitionedCatalogInvalidator(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public void invalidate(long productId) {
        redis.delete(List.of(
                "catalog:card:" + productId,
                "catalog:price:" + productId));
    }
}
```

A *hash tag* is the part of a key Redis Cluster hashes instead of the entire key when it finds a nonempty substring inside the first brace pair. Use the product ID as the tag to group the keys that must participate in the same command. Call `invalidate` after the PostgreSQL update commits. The example is the Redis side only; it does not make the database commit and cache deletion atomic.

```java
package com.example.catalog;

import java.time.Duration;
import java.util.List;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;

@Service
public final class CatalogCache {

    private static final Duration ENTRY_TTL = Duration.ofMinutes(5);

    private final StringRedisTemplate redis;

    public CatalogCache(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public String findCard(long productId) {
        return redis.opsForValue().get(cardKey(productId));
    }

    public void storeCard(long productId, String cardJson) {
        redis.opsForValue().set(cardKey(productId), cardJson, ENTRY_TTL);
    }

    public void storePrice(long productId, String priceJson) {
        redis.opsForValue().set(priceKey(productId), priceJson, ENTRY_TTL);
    }

    public void invalidate(long productId) {
        redis.delete(List.of(cardKey(productId), priceKey(productId)));
    }

    private static String cardKey(long productId) {
        return "catalog:{" + productId + "}:card"; // Hash only the product ID.
    }

    private static String priceKey(long productId) {
        return "catalog:{" + productId + "}:price";
    }
}
```

For product `42`, both keys hash `42`. Product `43` hashes a different input and may land on a different shard. Different products can still share a slot; the guarantee is that keys tagged with the *same* product ID stay together. Do not tag every key with `{catalog}`. That makes the multi-key example work at the cost of putting the whole catalog in one slot. If two keys do not need a single atomic operation, independent single-key commands avoid imposing that placement constraint.

Treat changing the key format as a deployment change. Old application instances will keep reading and invalidating the old keys until they are gone. Rehearse the rollout or use a deliberate namespace cutover, and budget for the database load while the new keys warm up.

**Key points**
- Configure Sentinel endpoints or Cluster seeds according to the deployment, not both.
- Keep application commands on Redis data connections; Sentinel is for discovery.
- Design hash tags around the smallest unit that needs a same-slot operation.
- A database commit and Redis invalidation are separate operations.

## Under the Hood

### How a Replica Catches Up

At startup, a replica configured to follow a primary connects to it, exchanges replication handshake messages, and sends `PSYNC`. That request identifies the replication history the replica knows and its position in that history. The *replication ID* identifies a write history; the *offset* tracks a position in the byte stream of changes. The primary retains a recent portion of that stream in a *replication backlog*. Its configured size is a trimming target, not a hard cap: shared buffer blocks still needed by replicas can delay trimming.

If the histories are compatible and the missing bytes are still retained, the primary sends the missing portion. That is a *partial resynchronization*. Otherwise, it starts a *full resynchronization*: the primary sends a snapshot of its data and then the stream of changes accumulated while the snapshot was created and transferred. The replica loads the snapshot before catching up on those changes. The backlog is what lets a brief disconnect avoid a full dataset transfer.

```mermaid
sequenceDiagram
    participant App as Java
    participant Pri as Primary
    participant Rep as Replica
    Rep->>Pri: PSYNC with replication ID and requested offset
    alt Compatible history and missing bytes retained
        Pri-->>Rep: Continue with missing bytes
    else Full sync needed
        Pri-->>Rep: Snapshot and changes needed to catch up
    end
    App->>Pri: SET catalog key with expiry
    Note over Pri: Apply the write locally
    par Client reply
        Pri-->>App: Reply OK
    and Asynchronous replication
        Pri->>Rep: Stream the change
        Rep-->>Pri: Report processed offset
    end
```

1. **Replica** sends `PSYNC` to **Primary**. When resuming, it supplies the replication ID and the offset of the next byte it needs. A fresh replica does not have a usable history to resume.
2. In **Compatible history and missing bytes retained**, **Primary** sends the missing bytes to **Replica** without replacing its dataset.
3. In **Full sync needed**, **Replica** loads a snapshot from **Primary** before applying the changes needed to catch up. This covers both an initial copy and a reconnect that cannot resume.
4. **Java** sends **Primary** a `SET` with an expiry, as `CatalogCache.storeCard` does. The primary updates its local dataset.
5. **Primary** can reply `OK` without waiting for replica progress. The reply and replication paths do not imply an order in which the two receivers get their bytes.
6. **Primary** streams the change to **Replica**, which applies the incoming replication stream in order.
7. **Replica** reports its processed offset to **Primary**. Those reports track progress; they do not retroactively change what `OK` meant.

The Java method uses the synchronous template API, so the calling application thread waits for its command result. Lettuce uses Netty event-loop threads to handle network I/O and decode responses. On the server, ordinary dataset mutations execute in order on Redis’s main command execution thread. A replica has its own server process and execution thread, and there is no application-thread wait for that replica to apply the write.

A full sync costs more than network bandwidth. Snapshot generation on the primary can involve a background child process. While it runs, the operating system may copy memory pages that the primary modifies so the child can still see the original snapshot. On a busy server, that can raise peak memory precisely when a replica is recovering. A replica also needs time and resources to load the snapshot and apply the changes that followed it.

### What Sentinel Actually Decides

Each Sentinel process monitors the named primary and its replicas. Sentinels also learn about peer Sentinels. When one Sentinel fails to get an acceptable response from the primary for the configured `down-after-milliseconds` interval, it marks the primary *subjectively down*: that is this Sentinel’s judgment, not a promotion decision.

A Sentinel asks its peers whether they also consider the primary down. Once the configured *quorum*, the required number of down opinions, is met, it can mark the primary *objectively down*. An acting Sentinel must also win authorization from a majority of the known Sentinels to lead the failover, and satisfy the quorum threshold when it is larger. With three Sentinels and a quorum of two, a lone Sentinel cannot replace the primary.

The elected Sentinel selects an eligible replica. Replica priority matters before replication offset; among otherwise equally preferred candidates, the more advanced offset is preferred. The leader asks the chosen replica to promote itself, the operation performed by `REPLICAOF NO ONE`, and waits for it to report itself as primary. The elected Sentinel can then return the promoted address in discovery replies while it reconfigures the other replicas. It switches its monitored primary record once that reconfiguration phase finishes or times out. When the old primary comes back under Sentinel’s control, it is configured as a replica rather than merged with the new primary.

A Sentinel-aware client can resolve the logical name with `SENTINEL get-master-addr-by-name catalog`. It does not receive a guarantee that every in-flight command will finish. Existing connections may break or encounter a server that no longer accepts writes; during recovery the client has to rediscover the primary and establish a usable connection. If a command times out, the caller cannot infer from the timeout alone whether Redis executed it.

### How Cluster Routes a Command

At startup the cluster client can discover slot ownership from a seed. The client caches a topology view so it does not have to perform a discovery round trip before each command. When `CatalogCache` reads `catalog:{42}:card`, the slot is computed from the CRC16 checksum of `42`, reduced modulo 16,384. The client can then look up the server that owns that slot.

```mermaid
sequenceDiagram
    participant App as Java
    participant Driver as Lettuce
    participant Cached as Node selected from cached map
    participant Target as Redirect target
    App->>Driver: GET catalog card
    Driver->>Cached: GET using cached slot map
    alt Responder reports a different owner
        Cached-->>Driver: MOVED with slot and owner address
        Driver->>Target: Retry GET
        Target-->>Driver: Return value or nil
    else Source is migrating the slot and lacks the key
        Cached-->>Driver: ASK with slot and importer address
        Driver->>Target: ASKING
        Driver->>Target: GET on same connection
        Target-->>Driver: Return value or nil
    else Selected node serves the request
        Cached-->>Driver: Return value or nil
    end
    Driver-->>App: Return decoded result
```

1. **Java** calls **Lettuce**, through `StringRedisTemplate`, to get the product card.
2. **Lettuce** computes the slot and sends `GET` to the **Node selected from cached map**.
3. A `MOVED` reply identifies the node the responder believes owns the slot. **Lettuce** retries there and can correct or refresh its topology view. `MOVED` does not say whether ownership recently changed.
4. During slot migration, the source still owns the slot but can return `ASK` when it lacks the requested key. The **Redirect target** is then the importing node, not the slot owner. **Lettuce** sends `ASKING` followed by `GET` on the same connection without treating that redirect as an ownership change.
5. On success, the responding node returns a value or Redis nil. **Lettuce** decodes it, and **Java** receives the string or `null`. No redirect is needed when the initially selected node serves the request.

Cluster nodes exchange topology and health information over a separate node-to-node connection called the *cluster bus*. When a primary is judged failed, an eligible replica can seek votes from the slot-owning primaries. A replica that wins a majority can promote itself and advertise ownership of its former primary’s slots. Sentinel does not participate. As with Sentinel, promotion cannot restore a write that never reached the promoted replica.

### See It Yourself

In a disposable, already configured deployment, inspect the replication link, Sentinel’s recorded primary, and Cluster’s slot assignment. The example commands assume the test processes are reachable on the indicated local ports. Do not use `SENTINEL FAILOVER` on a live system merely to observe the mechanism.

```bash
redis-cli -p 6379 INFO replication
redis-cli -p 6380 INFO replication
redis-cli -p 26379 SENTINEL get-master-addr-by-name catalog

redis-cli -p 7000 CLUSTER SHARDS
redis-cli -p 7000 CLUSTER KEYSLOT 'catalog:{42}:card'
redis-cli -p 7000 CLUSTER KEYSLOT 'catalog:{42}:price'
redis-cli -c -p 7000 GET 'catalog:{42}:card'
```

Compare the primary’s replication offset with the replica’s progress while the application writes. In a Cluster lab, both `KEYSLOT` commands should return the same number. Choose a reachable node that does not own that slot and send `GET` without `-c` to inspect `MOVED`. Then repeat with `-c`, which enables redirect following in `redis-cli`. Check Sentinel’s answer before and after stopping a disposable primary while leaving a quorum and an eligible replica reachable.

**Key points**
- Partial resynchronization requires a compatible history and retained backlog bytes.
- Sentinel’s down quorum and authorization to lead a failover are separate checks.
- `MOVED` reports a slot owner; `ASK` permits a one-command detour during migration.
- Replication and routing recovery do not make in-flight requests atomic or lossless.

## Plan for the Failure, Not Just the Topology

An *availability zone* is a location intended to isolate infrastructure failures within a region. Place voting processes and data copies so that losing one zone leaves both a viable failover decision and a viable replacement. Three Sentinels on one host are three processes with one point of failure. A Cluster primary and its only replica on the same host are two processes with no surviving copy when that host fails.

Reachability matters on both sides of discovery. Boot may connect to every configured seed, yet Redis Cluster can advertise a slot owner at an address unreachable from the Java application. Sentinel can likewise return an unreachable primary address. Check advertised addresses from the application’s network, including after promotion. For Cluster, also verify that Redis nodes can reach one another over the cluster bus; a working client port does not prove that the nodes can agree on failure or ownership.

```mermaid
flowchart TD
    Failure["Redis command fails or times out"]
    Boundary["Application latency budget"]
    Permit["Fallback permit available"]
    Database["Bounded PostgreSQL lookup"]
    Refuse["Return controlled failure"]
    Failure --> Boundary
    Boundary -->|"Budget remains"| Permit
    Boundary -->|"Budget exhausted"| Refuse
    Permit -->|"Yes"| Database
    Permit -->|"No"| Refuse
```

1. **Redis command fails or times out** means the Java service has no usable cache result. A timeout does not prove the server did nothing.
2. **Application latency budget** is the request time still available after the Redis attempt. **Budget exhausted** leads directly to **Return controlled failure** rather than starting work that cannot finish in time.
3. **Budget remains** leads to **Fallback permit available**. A permit is one unit of allowed concurrent database fallback work; this check protects the database when many Java requests miss Redis together.
4. **Yes** leads to **Bounded PostgreSQL lookup**, with its own timeout inside the remaining budget. **No** leads to **Return controlled failure** rather than building an unbounded queue.
5. **Return controlled failure** gives the caller a deliberate response, such as a service-unavailable result. It avoids turning a Redis incident into a PostgreSQL incident.

A *connection budget* is a bound on concurrent work allowed to reach a dependency. Enforce a database fallback budget across the service, not just per request. For example, four application instances each allowed eight concurrent fallback lookups can generate up to 32 such lookups at once. Check that total against the database’s available capacity, including its regular traffic. A client timeout limits how long one caller waits; it does not limit how many other callers start the same work.

Retries need the same discipline. Retrying `GET` once within the request budget can make sense, since a read can be repeated without a mutation. Do not apply the same rule to every write. For example, a timeout after `INCR` could mean the increment succeeded and the reply was lost. Retrying the increment can apply it twice. Also avoid stacking application retries on top of driver redirect handling and infrastructure retries without budgeting the combined work.

```bash
# Wrong after an ambiguous timeout: repeat a non-idempotent write.
redis-cli -p 6379 INCR catalog:views:42

# Check replication and cluster health from their respective endpoints.
redis-cli -p 6379 INFO replication
redis-cli -p 26379 SENTINEL CKQUORUM catalog
redis-cli -p 7000 CLUSTER INFO
```

`INCR` is non-idempotent: repeating it changes the result again. For a disposable derived counter, accept an uncertain update rather than blindly replaying it. If every increment is a business event that must count once, record the event under a unique ID in the system of record and derive the cache value from that record.

A network partition—a split in which some nodes cannot communicate—can leave an isolated former primary temporarily accepting writes. The following `redis.conf` excerpt shows a wrong fit and a better one for a very specific policy: **stop accepting catalog writes when there is no recently responsive replica**. It is not a universal Sentinel setting. Apply the chosen policy to servers that can become primary, not just the current primary.

```conf
# Wrong for this policy: no minimum replica requirement.
min-replicas-to-write 0
```

```conf
# Right for this policy if rejecting writes is acceptable.
min-replicas-to-write 1
min-replicas-max-lag 5
```

The second configuration requires at least one replica whose acknowledgement is recent enough under the configured lag threshold. It can restrict writes when replicas are lost, but it does not verify that a replica received a particular write. A primary with one replica can now reject writes while that replica is being replaced, even though the primary is healthy. That is an availability cost. For a cache, explicitly decide what happens if an invalidation is rejected: an old value might still be served until it expires or you repair the cache.

Monitor replication offsets and link state, full synchronization frequency, command errors, and end-to-end application latency. For Cluster, check slot coverage and redirect rates. Some redirects during slot movement are expected; persistent redirects during a stable deployment warrant checking topology refresh and advertised addresses. Alert on database fallback load as well. A small Redis incident is still a service incident if it floods the system of record.

**Key points**
- Distribute replicas and voters across failures you expect to survive.
- Test discovered addresses, not just the endpoints in `application.yml`.
- Bound fallback concurrency and total retry time independently.
- Minimum replica settings trade write availability for a narrower failure window.

## What Replication, Sentinel and Cluster Are NOT

```mermaid
flowchart LR
    Topology["Redis topology"]
    Backup["Independent backup"]
    Agreement["Strong write guarantee"]
    Even["Even load by default"]
    Topology -->|"Does not replace"| Backup
    Topology -->|"Does not imply"| Agreement
    Topology -->|"Does not create"| Even
```

1. **Redis topology** describes where copies live, how a primary is replaced, and how keys are routed. It does not answer every question about recovery, correctness, or capacity.
2. **Independent backup** means a separately recoverable copy. A replica follows current changes and therefore does not replace it.
3. **Strong write guarantee** here means a confirmed write survives the failure being considered. Regular replication and failover do not imply it.
4. **Even load by default** is not a property of slot assignment. The slot count does not account for key sizes, request frequency, or command cost.

### Not an Independent Backup

A replica follows deletes as readily as inserts. If an operator removes the wrong keys, the copy you intended to promote may already reflect the mistake. Failover solves a process or host failure; recovery from a bad change requires an independent restore path. For the catalog cache, that path can be rebuilding from PostgreSQL rather than backing up Redis, provided the database can sustain the rebuild.

### Not a Guarantee Against Lost Writes

Redis offers `WAIT` to ask for replica acknowledgement of writes previously issued on the *same connection*. For a small lab test, enter both commands in one interactive `redis-cli` session against a primary:

```text
SET catalog:{42}:card demo EX 300
WAIT 1 200
```

`WAIT 1 200` requests one replica acknowledgement and waits up to 200 milliseconds. Inspect the returned count; a count below one does not undo the `SET`. A successful count is not a disk-persistence guarantee, and failover is not a promise to promote one of the acknowledging replicas. Running these as two separate `redis-cli` invocations would not test acknowledgement of that `SET`, because the second command would use a different connection.

For a cache, even a lost delete is relevant. If the primary confirms the invalidation and fails before transmitting it, a promoted replica may still hold the stale entry. An expiry bounds its lifetime; it does not make the new primary immediately consistent with PostgreSQL.

### Not a Load Balancer for Hot Keys

Assigning a similar number of slots to each primary spreads hash space, not work. Two primaries can own the same number of slots while one serves the catalog home page’s most popular products and uses far more CPU. Creating more primaries does not split those keys. Measure request rates and memory per shard, and look for individual hot keys before rearranging slots.

**Key points**
- Replication copies mistakes as well as valid writes.
- `WAIT` measures acknowledgement on a connection, not durable commitment.
- Balanced slot counts do not guarantee balanced traffic or memory.

## Putting It All Together

Choose Sentinel if one primary can handle the catalog but the service cannot wait for an operator to replace it. Choose Cluster if the catalog needs more than one writable primary and its operations can be divided along sensible key boundaries. Use replication in either design, size the dataset for rebuild or recovery, and keep PostgreSQL authoritative for prices and product data.

```mermaid
flowchart LR
    Budget["Define tolerated failures"]
    Topology["Choose Sentinel or Cluster"]
    Deploy["Deploy copies and discovery"]
    Drill["Fail a primary safely"]
    Check["Check requests and fallback"]
    Budget --> Topology
    Topology --> Deploy
    Deploy --> Drill
    Drill --> Check
```

1. **Define tolerated failures** by writing down how much downtime, stale data, and PostgreSQL fallback traffic the catalog can accept.
2. **Choose Sentinel or Cluster** using the write and memory limits of one primary, plus the need for same-slot operations.
3. **Deploy copies and discovery** across failure boundaries, then verify that the application can connect to discovered nodes and that the expected voters can communicate.
4. **Fail a primary safely** in a disposable environment under representative traffic. Keep the intended replica and voting majority reachable for the first drill.
5. **Check requests and fallback** by recording command failures, time to resume successful cache operations, any stale entries after promotion, and peak database concurrency. In Cluster, also move a slot while requests run so you exercise redirects rather than promotion alone.

Repeat the drill with one condition deliberately missing. Isolate one Sentinel from its peers and verify that it cannot promote a replica by itself. In Cluster, test the loss of a primary with no eligible replica and observe what happens to its slots and to requests for other slots. Whether other slots remain serviceable depends in part on the cluster’s coverage policy. These are separate tests from proving that a healthy replica can take over.

The useful result is not a green check that says “Redis recovered.” It is knowing which catalog requests failed, whether any old prices came back, how soon the application found the right server, and whether PostgreSQL stayed within its budget. Those answers tell you whether the topology works for your application.

**Key points**
- Choose topology from measured capacity and explicit failure requirements.
- Rehearse missing voters, missing replicas, and slot movement as distinct failures.
- Judge recovery from Java request behavior and database load, not just Redis health.
