# Persistence: RDB and AOF

Your Java catalog importer processes product data one page at a time. PostgreSQL records which pages are complete. Redis, an in-memory data store, holds the latest count so the operations dashboard doesn’t have to query PostgreSQL on every refresh.

The importer publishes a count of 312. Redis replies `OK`, and the dashboard shows 312. Then the Redis host loses power. After restart, the dashboard shows 280, even though all 312 completed pages are still recorded in PostgreSQL.

Before the incident, the team treated two events as equivalent: Redis accepted the write, and Redis saved enough information to recover it. The reply confirmed the first. The restart exposed the difference.

After the incident, the team decides what it can tolerate. The dashboard may briefly show an older count, but it must never treat a missing count as zero. The importer resumes from PostgreSQL, and the dashboard can rebuild its count from there if Redis loses it.

**Persistence is the process of writing enough Redis state to storage to reconstruct the dataset after the in-memory copy is lost.**

## Choose What You Can Afford to Lose

Start with two targets. The **recovery point objective (RPO)** is how much recent data you can afford to lose, expressed as time. The **recovery time objective (RTO)** is how long you can afford to wait before the service is usable again. For the catalog dashboard, the team might allow 30 seconds of lost progress updates and two minutes to restore or rebuild the view. Those are requirements, not promises made by a Redis setting.

An **RDB snapshot** captures the dataset at one point in time and writes it in Redis’s binary format. An **append-only file (AOF)** records operations that change the dataset so Redis can replay them. In Redis 8, an AOF is normally a set of files: a base that represents earlier state, incremental files that contain subsequent changes, and a manifest that identifies which files to load and in what order.

```mermaid
flowchart LR
    W["Importer write"] --> M["Redis memory"]
    M --> S["Point-in-time snapshot"]
    S --> R["Standalone RDB file"]
    M --> C["Change records"]
    C --> A["AOF file set"]
```
1. **Importer write** changes the count in **Redis memory**, where dashboard reads find it.
2. With snapshots enabled, Redis captures a **Point-in-time snapshot** from **Redis memory**. Later writes do not change the state that snapshot represents.
3. Redis publishes the completed snapshot as a **Standalone RDB file**. This is what an RDB-only restart loads.
4. With AOF enabled, changes to **Redis memory** also produce **Change records**, so Redis can recover writes made between snapshots.
5. Redis appends **Change records** to the **AOF file set**. How much of that set survives a host failure depends in part on when Redis asks the operating system to make the file data durable.

Suppose a snapshot captures 280 pages at 12:00 and finishes at 12:00:03. If the host fails at 12:04 and that is the last completed snapshot, RDB recovers the state from 12:00, not 12:00:03. The snapshot does not include changes Redis accepted after the capture point. Here, the dashboard loses the newer count, not the completed work recorded in PostgreSQL. A snapshot schedule does not give you a hard upper bound: a save can start late, run long, or fail.

AOF can preserve more recent writes, at the cost of ongoing storage work and, depending on the policy, more time in the write path. A long AOF can also take longer to load because Redis must apply the changes after the base. Measure recovery with your data; file size alone does not tell you how long loading will take.

You can enable either mode, both, or neither. With both enabled, Redis normally loads the AOF on startup. It does not compare timestamps and choose the newer file, and it does not merge the standalone RDB into the AOF. Enable both only if you have a use for both outputs, such as routine AOF restarts and separate RDB backup copies.

**Key points**
- Set recovery point and recovery time targets before picking a storage policy.
- RDB recovers a point in time; AOF reconstructs state from a base and later changes.
- Redis normally loads AOF at startup when both modes are enabled.

## Build a Lab That Keeps Its Files

Use a local Redis 8 service and a Java publisher that writes an absolute count. The absolute value makes the exercise easy to repeat: writing 312 twice leaves the value at 312. Assume one ordered publisher per import. If two publishers send different counts out of order, persistence preserves the resulting value; it doesn’t decide which publisher was right.

A **named volume** is storage Docker manages separately from a container. Redis needs to write to that volume, not just to any directory in the container. Matching the Redis `dir` setting to the mount target is what connects the two.

```mermaid
flowchart LR
    J["Java publisher"] --> P["Local Redis port"]
    P --> R["Redis container"]
    R --> D["Redis data directory"]
    D --> V["Named Docker volume"]
```
1. **Java publisher** sends a write through **Local Redis port**, the port published on the host’s loopback address.
2. **Local Redis port** forwards the connection to **Redis container**, which executes the write.
3. **Redis container** puts its persistence files in **Redis data directory**, configured as `/data`.
4. **Redis data directory** is backed by **Named Docker volume**, so replacing the container does not replace the files.

Put this in `compose.yaml`:

```yaml
services:
  redis:
    image: redis:8
    command: ["redis-server", "/usr/local/etc/redis/redis.conf"]
    ports:
      - "127.0.0.1:6379:6379"
    volumes:
      - ./redis.conf:/usr/local/etc/redis/redis.conf:ro
      - redis-data:/data # Keep this mount aligned with Redis dir.

volumes:
  redis-data: {}
```

Put this in `redis.conf` beside it:

```conf
bind 0.0.0.0
protected-mode no
dir /data
dbfilename dump.rdb

save ""
save 60 1

appendonly yes
appendfilename appendonly.aof
appenddirname appendonlydir
appendfsync everysec
aof-use-rdb-preamble yes
stop-writes-on-bgsave-error yes
```

This is an unauthenticated lab service. Publishing the port on `127.0.0.1` limits access through the host port, but it does not prevent peers on the Docker network from connecting. Do not use this configuration on a shared network. The first `save` clears the automatic snapshot rules. The second makes a background save eligible once the elapsed time exceeds 60 seconds and at least one change has accumulated. Redis measures elapsed time from its last-save timestamp, which it initializes at startup and updates after a successful save. It is not a timer that promises a new file every minute.

In a Spring Boot application with `spring-boot-starter-data-redis`, set the connection in `src/main/resources/application.yml`:

```yaml
spring:
  data:
    redis:
      host: "127.0.0.1"
      port: 6379
```

The component receives a `StringRedisTemplate`, Spring Data Redis’s client facade for string keys and values. The importer calls `publish` after recording the completed work in PostgreSQL. A missing Redis value stays missing so the caller can decide whether to show an unknown count or look up the durable one.

```java
package com.example.catalog;

import java.util.OptionalLong;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

@Component
public class CatalogImportProgress {
    private final StringRedisTemplate redis;

    public CatalogImportProgress(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public void publish(long importId, long completedPages) {
        redis.opsForValue().set(key(importId), Long.toString(completedPages)); // Updates the view, not the checkpoint.
    }

    public OptionalLong find(long importId) {
        String value = redis.opsForValue().get(key(importId));
        return value == null ? OptionalLong.empty() : OptionalLong.of(Long.parseLong(value));
    }

    private String key(long importId) {
        return "catalog:import:" + importId + ":processed-pages";
    }
}
```

Start Redis and use `redis-cli`, the Redis command-line client, to send the same `SET` as `publish(42, 312)`. Wait for `PING` to succeed before sending the write.

```bash
docker compose up -d redis
docker compose exec -T redis redis-cli PING
docker compose exec -T redis redis-cli SET catalog:import:42:processed-pages 312

# Wrong for a restart test: this removes the named volume.
# docker compose down --volumes

# Right: replace the container and keep the named volume.
docker compose up -d --force-recreate redis
```

Once Redis is ready again, read the value:

```bash
docker compose exec -T redis redis-cli GET catalog:import:42:processed-pages
```

With no other writers, expect `312`. This exercise tests that a replacement container can find and load the files. Compose normally gives Redis a chance to shut down cleanly, so this exercise does not simulate a power failure or tell you which acknowledged writes would survive one.

**Key points**
- Mount persistent storage at the same path configured by Redis `dir`.
- Replacing a container and deleting its volume are different failure scenarios.
- Keep a missing progress value distinct from a real count of zero.

## Under the Hood

### From `SET` to a File Sync

Redis processes commands that mutate the dataset on its main thread, even when network I/O uses separate threads. For this example, the keyspace is the lookup structure that maps the import key to its value. The AOF buffer is a separate, in-memory sequence of bytes waiting to be written to the current incremental file.

```mermaid
sequenceDiagram
    participant App as Java
    participant Main as Redis main
    participant OS as Operating system
    participant Sync as Sync worker
    App->>Main: SET count to 312
    Note over Main: Update keyspace and queue OK
    Note over Main: Encode write in AOF buffer
    alt Redis proceeds with the AOF write
        Main->>OS: Write buffered bytes
        opt Sync is due and no previous sync is in progress
            Main->>Sync: Queue file sync
            Sync->>OS: Request file sync independently of reply
        end
    else Earlier sync causes Redis to defer the AOF write
        Note over Main: Bytes remain in the Redis AOF buffer
    end
    Main-->>App: Reply without waiting for durability
```
1. **Java** sends the `SET` command to **Redis main**, which dispatches it for execution.
2. **Redis main** updates the keyspace and queues `OK` in the client’s output buffer. Queuing a reply is not the same event as delivering it.
3. **Redis main** encodes the write in the AOF buffer so it can be replayed later.
4. If the flush proceeds, **Redis main** writes the bytes to the **Operating system**. A successful file write can leave them in the operating system’s page cache.
5. If a previous `everysec` sync is still in progress, **Redis main** can briefly defer the file write instead.
6. When a sync is due and none is in progress, **Redis main** can queue one on the **Sync worker**, which requests a file sync from the **Operating system** independently of the reply.
7. **Redis main** can reply to **Java** before a sync covering the write finishes, or even before the bytes reach the operating system if the file write was deferred.

In Redis source, `call` runs the command handler, `setCommand` for this write. Write propagation uses `feedAppendOnlyFile` to encode the effective change in the Redis Serialization Protocol, or RESP. For the plain `SET` in the lab, this is a command and its arguments encoded as an array of byte strings. Redis appends that representation to its AOF buffer; it does not serialize the whole dataset on each write.

`flushAppendOnlyFile` attempts to drain the buffer to the active AOF file; under `everysec`, it can defer the write while a previous sync is in progress. The operating system can accept the bytes into its **page cache**, memory it uses to hold file contents, and flush them later. A **file sync** asks the operating system to make the written data durable rather than merely accepting it into that cache. With `appendfsync everysec`, the sync runs on a background worker, but the main thread still has to write the bytes. Slow storage can delay or stall that write, and a deferred write or a slow sync can leave more than one second of acknowledged changes unsynced. That is why `everysec` is not a guaranteed one-second loss limit. A Redis process crash can leave the operating system and its cache intact; a host power loss does not, so unsynced bytes in the page cache are at risk only in the second case.

### How RDB Captures a Moving Dataset

When you run `BGSAVE`, Redis calls `rdbSaveBackground` to start a child process using **fork**. Fork gives the child a view of the parent’s address space. The two processes initially share physical memory pages. With **copy-on-write**, the operating system makes a private copy of a shared page when one process needs to modify it. The parent can therefore keep accepting writes while the child reads the old values.

The child serializes the snapshot into a temporary file, then renames the completed file into place. That publication step is why readers of `dump.rdb` do not see a file gradually being filled by the current save. The parent collects the child’s result and updates its save status. If the child fails before publication, the new snapshot is not available; the previous completed file is still the recovery point if it remains intact.

The trade-off is that fork can pause command processing while the operating system sets up the child’s memory mappings. After fork, a write-heavy workload can copy many pages before the child finishes. You can see a memory spike even when the size of the dataset barely changes: overwriting existing values is enough to dirty shared pages.

### How AOF Rewrite Replaces History With State

If the importer writes a thousand progress updates, Redis needs the current count to rebuild the view, not all thousand intermediate counts. An **AOF rewrite** creates a new base from current state and retains the later changes needed to bring it up to date. With `aof-use-rdb-preamble yes`, the base uses the binary RDB format. That base belongs to the AOF file set; it is not the standalone `dump.rdb`.

```mermaid
flowchart TD
    R["Rotate incremental file"] --> F["Fork point"]
    R --> I["Active incremental file"]
    F --> B["Child writes new base"]
    F --> W["Parent appends new changes"]
    W -->|appends to| I
    B --> M["Publish new manifest"]
    M -->|references| I
    M --> D["Retire old files"]
```
1. **Rotate incremental file** opens and registers the **Active incremental file** before the **Fork point**.
2. From the **Fork point**, **Child writes new base** serializes the dataset as it existed at that boundary.
3. **Parent appends new changes** records any subsequent writes in the **Active incremental file** while the child builds the base.
4. After the child succeeds, the parent installs the new base and attempts to **Publish new manifest**. Successful publication makes the replacement chain authoritative.
5. The new manifest lists the **Active incremental file** after the base even if no new writes arrived. That file stays open for appends.
6. Only after **Publish new manifest** can Redis **Retire old files** that the new manifest no longer needs.

For an already enabled AOF, `rewriteAppendOnlyFileBackground` starts this process. Redis keeps the old chain usable, including the new incremental file, until the replacement is published. If the child fails, Redis has not committed to the unfinished base. This is also why a backup that copies files individually during a rewrite can be invalid: the manifest and the files it names may come from different generations.

### How Startup Rebuilds the Dataset

At startup, Redis must rebuild the in-memory dataset before serving normal client commands. In AOF mode, `loadAppendOnlyFiles` reads the file set identified by the manifest. Redis loads the base first, using the RDB decoder if the base is binary. It then applies the incremental commands in order through an internal replay client, not through a network connection. In RDB-only mode, `rdbLoad` reads the standalone snapshot instead; there are no later AOF records to apply on that path. Do not assume a missing or corrupt AOF triggers a fallback to `dump.rdb`.

### See It Yourself

In the lab, run `BGSAVE`, then check `INFO persistence` until the save is no longer in progress and `rdb_last_bgsave_status` reports success. The lab also schedules automatic saves, so if one is already running, let it finish. Run `BGREWRITEAOF` and confirm that Redis started or scheduled the rewrite. Poll `INFO persistence` until both `aof_rewrite_scheduled` and `aof_rewrite_in_progress` are `0`. Inspect the manifest only if `aof_last_bgrewrite_status` then reports `ok`. A tiny dataset can finish before you observe either operation in progress.

```bash
docker compose exec -T redis redis-cli BGSAVE
docker compose exec -T redis redis-cli INFO persistence

# Run after the background snapshot finishes.
docker compose exec -T redis redis-cli BGREWRITEAOF
docker compose exec -T redis redis-cli INFO persistence

# Inspect after the rewrite finishes.
docker compose exec -T redis ls -l /data /data/appendonlydir
docker compose exec -T redis cat /data/appendonlydir/appendonly.aof.manifest
```

Run a second rewrite and compare the filenames in the two manifests. The standalone `dump.rdb` is outside the AOF directory. The manifest, rather than the mere presence of a file, determines whether a base or incremental file belongs to the replay chain.

**Key points**
- Executing a command, writing its AOF bytes, and syncing those bytes are separate events.
- Background RDB saves and background AOF rewrites use fork and copy-on-write. The synchronous `SAVE` command does not fork.
- AOF rewrite publishes a new base and replay chain; startup follows the manifest.

## Budget for the Failure Modes

Persistence work competes with the traffic it protects. Watch what happens during peak write load, not just when a developer runs `BGSAVE` against a quiet instance. **Headroom** is the memory, disk space, or processing capacity you leave unused so the system can absorb a temporary increase.

```mermaid
flowchart TD
    J["Background snapshot or rewrite"] --> F["Fork pause"]
    J --> D["Child writes files"]
    J --> S["Shared memory pages"]
    D --> C["Storage contention"]
    F --> L["Slower Redis replies"]
    C --> L
    S --> P["New writes copy pages"]
    P --> H["Less memory headroom"]
    H --> K["Possible process kill"]
```
1. A **Background snapshot or rewrite** creates a child and can cause a **Fork pause** while the operating system sets it up.
2. For a **Background snapshot or rewrite**, the **Child writes files** to produce a new snapshot or base.
3. A **Background snapshot or rewrite** starts with **Shared memory pages**, not an immediate full copy of the dataset.
4. When **Child writes files** uses the same storage as AOF appends and syncs, the work can cause **Storage contention**.
5. **Fork pause** can cause **Slower Redis replies** because the main thread cannot process commands during the pause.
6. **Storage contention** can also cause **Slower Redis replies** when the main thread waits for file writes or synchronous file syncs.
7. With **Shared memory pages**, **New writes copy pages** when the parent changes memory the child still needs.
8. As **New writes copy pages**, there is **Less memory headroom** until the child exits.
9. **Less memory headroom** can lead to a **Possible process kill** if the operating system enforces a container memory limit. Redis’s `maxmemory` setting is not a cap on all memory used during persistence.

Pick a sync policy by measuring the whole write path. With the default `no-appendfsync-on-rewrite no`, `appendfsync always` puts an AOF sync on the path to acknowledging writes, so slow storage directly raises write latency. It does not protect against losing the storage device. `appendfsync everysec` moves the sync off that path in normal operation, with a window in which acknowledged changes may be lost. `appendfsync no` still writes the AOF, but relies on the operating system to decide when to flush it. That is not the same as switching AOF off.

Disk capacity is a separate limit. Allow room for an old AOF chain, a new base being built, and incremental growth while the rewrite runs. If you also take snapshots, allocate space for the current snapshot and the temporary file that will replace it. Growing write latency and dwindling disk space are useful signals before an operation fails.

```bash
docker compose exec -T redis redis-cli INFO persistence
docker compose exec -T redis redis-cli INFO stats
docker compose exec -T redis redis-cli INFO memory
```

Track `rdb_last_bgsave_status`, `aof_last_bgrewrite_status`, and `aof_last_write_status`; a successful rewrite does not prove current appends still work. Watch `aof_delayed_fsync` for increases, `latest_fork_usec` for recent fork cost, and `rdb_last_cow_size` and `aof_last_cow_size` for copy-on-write costs from completed jobs. Pair those with disk free space, peak container memory, and application write latency. A single healthy reading after the child exits can miss the peak that matters.

The lab sets `stop-writes-on-bgsave-error yes`. With automatic snapshots configured, a failed background save can cause Redis to reject writes even if AOF still works. If the Java publisher starts failing, check the save status, free space, and file permissions before changing the setting. Turning the check off removes the write refusal; it does not make the next snapshot succeed.

**Key points**
- Test fork and rewrite under peak write load, with production-like memory and storage limits.
- Leave disk room for overlapping generations and memory room for copied pages.
- Alert on failed saves, failed appends, and delayed syncs as separate symptoms.

## What Redis Persistence Is NOT

```mermaid
flowchart LR
    W["Application write"] --> V["Redis value"]
    V --> R["Redis reply"]
    V --> F["Local persistence files"]
    F --> B["Independent backup"]
    W --> A["Separate audit record"]
```
1. **Application write** changes a **Redis value**, the working state used by the dashboard.
2. Execution of the **Redis value** update produces a **Redis reply**. The reply alone does not say which sync policy covers the update.
3. The **Redis value** is represented in **Local persistence files** through snapshotting or write recording, according to the configured mode.
4. **Local persistence files** become an **Independent backup** only when a separate backup operation makes a recoverable copy outside the failure boundary of those files.
5. **Application write** can also lead to a **Separate audit record**, but only if the application explicitly records that event. Redis persistence does not create it.

### A Per-Write Durability Receipt

`OK` is the success reply for `SET`, not a report containing a recovery point. In the lab’s `everysec` policy, a Java call can return before the relevant sync completes. Pressing the dashboard’s refresh button and seeing 312 proves that Redis can read 312 from its current dataset. It doesn’t prove that a replacement host can recover 312.

### An Independent Backup

The named volume protects against replacing a container. If the storage that holds the volume is destroyed, it can take both RDB and AOF with it. A backup needs an independent copy and a tested way to restore it. For multipart AOF, copying just the manifest is wrong: it contains filenames, not the dataset.

For this lab, pause the publisher, stop Redis, and copy the entire stable AOF directory. Confirm a clean shutdown before copying. This simple procedure interrupts service; for an online production backup, use a method that captures the file set at one consistent point. Use a fresh destination for each rehearsal.

```bash
# Wrong: this copies filenames without the data files.
# docker compose cp redis:/data/appendonlydir/appendonly.aof.manifest ./manifest-only.backup

# Right for this lab: copy a stable file set after a clean stop.
docker compose stop -t 120 redis
docker compose logs --tail=30 redis
mkdir ./backup
docker compose cp redis:/data/appendonlydir ./backup/
docker compose start redis
```

### An Audit Trail

An **audit trail** is a record of who did what and when, kept so you can investigate or verify past actions. AOF rewrite deliberately removes the need to replay intermediate states. After a rewrite, the base may tell you the import has reached 312 pages, with no record that it once showed 280. If you need to know which work completed, or why a count changed, record that information in the system that owns the import.

**Key points**
- A success reply and a confirmed recovery point are different facts.
- A backup must survive the failure you’re preparing for and include the complete file set.
- AOF reconstructs the dataset; it does not preserve a business history.

## Putting It All Together

Test two things separately: whether Redis can restart from its normal storage, and whether you can recover after losing that storage. The container replacement checked the first. The backup made after the clean stop gives you a file set for the second. Restore it in a disposable Redis instance that has no published port and no access to the original data volume.

```mermaid
flowchart LR
    W["Known count of 312"] --> C["Stable AOF copy"]
    C --> I["Isolated Redis restore"]
    I --> V["Verify recovered count"]
    V --> T["Compare with recovery targets"]
```
1. **Known count of 312** gives you an expected value. Leave the publisher paused so you know what state the copy should contain.
2. **Stable AOF copy** captures the manifest and its files together, rather than borrowing part of the working data directory during restore.
3. **Isolated Redis restore** loads the copy into a separate process. A successful load does not depend on the live service or its volume.
4. **Verify recovered count** reads the key after startup. Checking the recovered value catches errors that a running Redis process alone cannot.
5. **Compare with recovery targets** uses the age of the copied data and the elapsed time to a usable result. The test shows which targets the restore meets and which it misses.

Run this from the directory containing the `backup` folder. The backup is mounted read-only, and Redis runs against a writable copy in its own data directory.

```bash
docker run -d --name catalog-redis-restore --network none \
  --mount "type=bind,src=$(pwd)/backup,dst=/backup,readonly" \
  redis:8 sh -ec '
    cp -R /backup/appendonlydir /data/
    exec redis-server --dir /data --save "" --appendonly yes \
      --appenddirname appendonlydir --appendfilename appendonly.aof
  '

docker logs catalog-redis-restore
```

Once the logs show Redis is ready, check the restored key. The `test` command succeeds only when the value is exactly `312`.

```bash
test "$(docker exec catalog-redis-restore redis-cli --raw \
  GET catalog:import:42:processed-pages)" = "312"

# Remove only the disposable restore container and its anonymous volume.
docker rm -f -v catalog-redis-restore
```

In production, check several representative keys, not just one marker. Measure from the service disruption to the point at which the application can serve correct results again, including any delay before recovery begins. Include fetching the backup and getting a new instance ready, not just Redis load time. For an incomplete AOF tail, `aof-load-truncated yes` can allow recovery up to a usable boundary; it does not repair arbitrary corruption. If startup refuses the files, preserve the originals and test any repair on a copy. Getting Redis to start is not enough if the repaired state fails your checks.

Finally, decide whether to keep persistence at all. If PostgreSQL can rebuild the dashboard inside its recovery target without a surge of queries overwhelming it, Redis can be disposable: disable automatic snapshots with `save ""` and AOF with `appendonly no`. If rebuilding is too slow, keep the mode that meets the tested target. Either way, the Java importer resumes from PostgreSQL, not from the dashboard count. Redis persistence changes how quickly the view returns, not what counts as completed work.

**Key points**
- Rehearse a normal restart and an independent restore as different tests.
- Measure recovered data age and time to usable service, not just whether Redis starts.
- Keep business checkpoints in the system that owns them, even when Redis can recover a recent copy.
