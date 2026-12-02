# Volumes and Persistence

On Monday, you run a Java orders service and PostgreSQL in two Docker containers. You submit order `1042`, restart the database container, and fetch the order again. You conclude that the database survives a deployment.

On Tuesday, a teammate removes the database container and creates another one from the same image. The new database starts, the service reconnects, and order `1042` is gone. Monday’s restart kept the same container. Tuesday’s replacement did not.

The order had been written to storage tied to the old container. The image supplied the database software, but it did not contain the rows written after the container started. The missing decision was where PostgreSQL should store those rows.

You create a Docker volume named `orders-pgdata` and attach it at the directory PostgreSQL uses for its data. Now you can remove the database container, create a replacement, and read the same order. You can also point the replacement at the wrong directory and make a healthy database look empty.

**A Docker volume is storage managed by Docker that you mount at a path inside a container and can keep independently of that container’s lifecycle.**

## Choose What Outlives the Container

A container image is the packaged starting filesystem for a container. When Docker creates a container, it gives that container a *writable layer*: a place to record filesystem changes without modifying the image. Stopping and starting the container preserves this layer. Removing the container discards it.

A *mount* makes another filesystem location available at a path. A write under a mounted path goes to the mounted storage rather than to the container’s writable layer. The important question is not “Does this container persist?” but “Where does this particular write land?”

```mermaid
flowchart LR
    W["Application write"] --> P["Path inside container"]
    P -->|"No mount covers path"| L["Container writable layer"]
    P -->|"Named or anonymous volume covers path"| V["Volume storage"]
    P -->|"Bind mount covers path"| H["Selected host path"]
    P -->|"Tmpfs mount covers path"| T["Temporary memory-backed storage"]
```
1. **Application write** opens or updates a file, and **Path inside container** determines which storage the process reaches.
2. If no mount covers the path, the change goes to **Container writable layer**. Restarting the same container retains it; replacing the container does not.
3. If a named or anonymous volume covers the path, the change goes to **Volume storage**. A replacement can explicitly attach the same volume using its supplied or Docker-generated name.
4. If a bind mount covers the path, the change goes to **Selected host path**. You choose that host directory or file yourself instead of having Docker manage a volume.
5. If a tmpfs mount covers the path, the change goes to **Temporary memory-backed storage**. Its contents do not survive stopping the container.

For the orders service, persist PostgreSQL’s data, not the Java container’s filesystem. The service can be disposable if it keeps no durable local files. A database row is a record managed by PostgreSQL; sending that record to PostgreSQL is not the same as writing it to a file in the Java container.

Use a named volume when Docker should manage the storage location and operators should refer to it by a stable name. Use a bind mount when a particular host path is part of the requirement, such as making a developer’s local configuration file available inside the container. Use tmpfs for disposable scratch files that should not remain on disk as ordinary container files. Keep that scratch space bounded: it consumes memory, and on Linux tmpfs pages can be swapped depending on host configuration.

A volume with no name supplied by you is an *anonymous volume*. Docker assigns it a name, and Docker does not automatically select it when you create a replacement. That distinction matters with database images: an image can declare a volume itself. A run command with no explicit mount does not necessarily mean the database writes to the writable layer. Inspect the container instead of guessing.

**Key points**
- Restart keeps a container’s writable layer; replacement does not.
- The path a process writes to determines which storage receives the write.
- Use a named volume when a replacement must reattach the same data deliberately.

## Prove It With an Orders Database

Run this exercise against a Docker Engine you control. It uses PostgreSQL 18 as the explicit image tag for the exercise and mounts `/var/lib/postgresql`, the data mount location for that official image. The *data directory* is the directory PostgreSQL uses for its database files; it sits below that mount. Treat the mount target and image tag as a pair when adapting the example. In particular, do not borrow a target from an older image without checking where your chosen image writes.

The example publishes the database on host loopback so a Spring Boot service running on the same machine can reach it. Set the password in your shell before running the commands. The `--env POSTGRES_PASSWORD` flag passes an exported value from the shell into the container.

```bash
export POSTGRES_PASSWORD='local-orders-demo-only'

docker volume create orders-pgdata

docker run --detach \
  --name orders-db \
  --publish 127.0.0.1:5432:5432 \
  --env POSTGRES_PASSWORD \
  --env POSTGRES_DB=orders \
  --mount type=volume,source=orders-pgdata,target=/var/lib/postgresql \
  postgres:18
```

Point your existing Java service at the database with this `application.yml`. The Java service needs the PostgreSQL JDBC driver and a configured Spring Boot data source. A *data source* supplies database connections to the application. The loopback address here is correct because the Java process runs on the host; inside a container, `127.0.0.1` would refer to that container instead.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://127.0.0.1:5432/orders
    username: postgres
    password: "${POSTGRES_PASSWORD}"
```

For the exercise, act as the service’s write path by inserting one order through `psql`, PostgreSQL’s command-line client. That gives you a row to verify independently of the application. Wait until the following TCP readiness check reports that PostgreSQL is accepting connections before running the SQL. Acceptance proves the server is listening; it does not prove that a particular schema or row exists.

```bash
docker exec orders-db pg_isready -h 127.0.0.1 -U postgres -d orders

docker exec --interactive orders-db \
  psql -v ON_ERROR_STOP=1 -U postgres -d orders <<'SQL'
CREATE TABLE orders (
    id bigint PRIMARY KEY,
    status text NOT NULL
);

INSERT INTO orders (id, status) VALUES (1042, 'PAID');
SQL
```

```mermaid
flowchart LR
    C["Create orders-pgdata"] --> A["Start orders-db"]
    A --> I["Insert order 1042"]
    I --> R["Remove orders-db"]
    R --> B["Start replacement orders-db"]
    B --> Q["Read order 1042"]
```
1. **Create orders-pgdata** allocates a named volume so you can identify the same storage across runs.
2. **Start orders-db** attaches that volume at `/var/lib/postgresql`. On the first run, PostgreSQL initialization creates the database files there.
3. **Insert order 1042** commits a row to the `orders` database. The database writes to storage under the mount.
4. **Remove orders-db** stops and removes the container in the exercise, leaving `orders-pgdata` intact.
5. **Start replacement orders-db** creates a new container and attaches the same volume at the same path. PostgreSQL opens the existing database files.
6. **Read order 1042** checks the replacement’s data rather than relying on its name or readiness status.

Try the wrong version conceptually first. This command omits the explicit mount. The replacement may start successfully, but it has not been told to attach `orders-pgdata`. The official image can use a new anonymous volume instead. Do not run this version as part of the exercise.

```bash
# Wrong: reusing the container name does not reattach orders-pgdata.
docker run --detach \
  --name orders-db \
  --publish 127.0.0.1:5432:5432 \
  --env POSTGRES_PASSWORD \
  --env POSTGRES_DB=orders \
  postgres:18
```

The correct replacement specifies the volume again. Use a normal stop before removing the test database so PostgreSQL gets the opportunity to shut down cleanly.

```bash
docker stop orders-db
docker rm orders-db

# Right: reattach the same named volume at the data mount target.
docker run --detach \
  --name orders-db \
  --publish 127.0.0.1:5432:5432 \
  --env POSTGRES_PASSWORD \
  --env POSTGRES_DB=orders \
  --mount type=volume,source=orders-pgdata,target=/var/lib/postgresql \
  postgres:18

docker exec orders-db pg_isready -h 127.0.0.1 -U postgres -d orders
```

Once the readiness check succeeds, query the row. The query should return `1042|PAID`. If the database is reachable but the table is missing, inspect storage before recreating the schema. Creating a new table can hide the fact that you attached an empty volume.

```bash
docker exec orders-db psql -v ON_ERROR_STOP=1 \
  -U postgres -d orders -At \
  -c 'SELECT id, status FROM orders WHERE id = 1042'
```

The demonstration uses a local password and connects as the database superuser. Those choices make the exercise short, not a deployment template. A deployed Java service should use a database role with only the permissions it needs and receive credentials through the deployment’s secret-management mechanism.

**Key points**
- Test persistence by removing and replacing the container, not by restarting it.
- Reuse both the volume name and the mount target used by the database image.
- A listening database is not evidence that you attached the right data.

## Under the Hood

`docker volume create orders-pgdata` asks the Docker daemon to create a volume object under that name. The *daemon* is the service that manages Docker objects and starts containers. A *volume driver* provides the storage for a volume. In this exercise, the default `local` driver supplies storage on the machine running the daemon. If your Docker client talks to a remote daemon, “local” means local to that daemon, not to your shell.

The line `--mount type=volume,source=orders-pgdata,target=/var/lib/postgresql` describes a mapping. The type selects a Docker volume, the source names `orders-pgdata`, and the target identifies a directory inside the container. Omitting the source creates an anonymous volume. Docker records the mount with the container’s configuration. A later `docker start` reuses that configuration; a fresh `docker run` creates a new configuration and needs the mapping again.

```mermaid
sequenceDiagram
    participant CLI as CLI
    participant D as Docker daemon
    participant V as Local driver
    participant C as containerd
    participant R as OCI runtime
    participant P as Image entrypoint / PostgreSQL
    CLI->>D: Create orders-pgdata
    D->>V: Create volume storage
    V-->>D: Volume available
    CLI->>D: Create orders-db with volume mapping
    D->>V: Resolve named volume
    V-->>D: Volume reference
    D-->>CLI: Container created
    CLI->>D: Start orders-db
    D->>V: Prepare volume for startup
    V-->>D: Source path
    D->>C: Start container task with mount mapping
    C->>R: Set up and start container
    R->>R: Install mount before running entrypoint
    R->>P: Run image entrypoint
    P->>P: Initialize if needed, then start PostgreSQL
    P->>P: Later, handle the order transaction
```
1. **CLI** sends **Docker daemon** the request to create `orders-pgdata`. The daemon owns the volume record, so the name is resolved on the daemon’s host.
2. **Docker daemon** asks **Local driver** to create the storage that backs the record. **Local driver** reports that the storage is available; no database process has started yet.
3. **CLI** asks **Docker daemon** to create `orders-db`. The daemon resolves the named volume and records the mount with the container configuration.
4. After creation succeeds, **CLI** sends a separate start request. **Docker daemon** prepares the volume for startup and obtains the source path from **Local driver**.
5. **Docker daemon** passes the mount mapping to **containerd**, which starts the container through the **OCI runtime**. The Open Container Initiative runtime specification defines how mounts are described in the runtime configuration.
6. **OCI runtime** sets up the mount before running the image’s startup process. That order matters: PostgreSQL initialization must see the mounted directory on its first access.
7. **OCI runtime** starts the image process represented by **PostgreSQL**. The image’s entrypoint, its startup program, checks whether it needs to initialize the data directory before starting the running database.
8. **PostgreSQL** opens the data directory and handles the order transaction. The write goes through the mount because the process already sees that mapping when it opens its files.

One startup detail can change what you find in a new volume. If the mount target already contains files in the container filesystem and the volume is empty, Docker normally copies those files into the volume before the container process starts. This is Docker populating a volume, not PostgreSQL initializing a database. `volume-nocopy` opts out. A nonempty volume is not refreshed with image files on each start. A bind mount does not copy the image files either; it obscures what was at the target while that mount is present.

```bash
docker volume create orders-nocopy-demo

# Skip Docker's initial copy into this disposable volume.
docker run --rm --entrypoint sh \
  --mount type=volume,source=orders-nocopy-demo,target=/var/lib/postgresql,volume-nocopy \
  postgres:18 -c 'ls -la /var/lib/postgresql'

docker volume rm orders-nocopy-demo
```

On Linux, the container process sees a *mount namespace*: its own view of which filesystems are attached at which paths. When a PostgreSQL process opens a file below the mounted directory, the kernel looks up the path in that view and crosses into the volume. Docker does not relay each file write. The database processes and the kernel perform ordinary filesystem I/O on the backing storage. On Docker Desktop with Linux containers, this Linux filesystem view is inside the Docker-managed virtual machine.

That distinction explains both performance and durability. The volume driver determines where the storage comes from; the kernel and backing filesystem determine how the mounted files are accessed. PostgreSQL still decides what must be written for a transaction to survive a crash. It uses a *write-ahead log* (WAL), a record of changes that can be replayed during recovery. Under normal synchronous commit settings, PostgreSQL waits for the required WAL to be flushed before acknowledging a commit. A mount moves the files off the disposable container layer; it does not replace the database’s write ordering or make unreliable storage honor flushes.

When the container stops, the running process exits and its mount view goes away. Removing the container deletes its configuration and writable layer; it does not delete this named volume. When the replacement starts, the runtime builds a new mount view that leads to the same backing files. The new PostgreSQL processes are not continuations of the old processes. They reopen the data and recover as needed.

### See It Yourself

Inspect the configured mounts, then ask PostgreSQL where it actually writes. Compare the returned directory with the volume’s `Destination`; the data directory should lie under that destination. Use `docker volume inspect` to identify the driver and the daemon-side mount point. Do not edit database files at that mount point.

```bash
docker inspect orders-db --format '{{json .Mounts}}'
docker volume inspect orders-pgdata

docker exec orders-db psql -U postgres -d orders -At \
  -c 'SHOW data_directory'

docker exec orders-db cat /proc/self/mountinfo
```

The last command prints the Linux mount view seen inside the running container. Look for `/var/lib/postgresql`. Run these checks before and after replacing `orders-db`: the container changes, but the named volume mapping and the database directory should agree both times.

**Key points**
- Docker sets up mounts before the image startup process runs.
- Docker can populate an empty volume once; it does not merge image files into existing data.
- The kernel routes database file I/O directly to the mounted filesystem.
- Compare the configured mount destination with the database’s actual data directory.

## Operate It Under Load

A *logical backup* exports database objects and rows in a form a database tool can restore. For PostgreSQL, `pg_dump` can take a consistent backup of one database while the server is running. That is different from copying a live data directory file by file: the files can change as the copy proceeds and need not form a recoverable whole. If you need a physical copy of the database files, use a PostgreSQL-supported backup method and plan for the required WAL.

```mermaid
flowchart LR
    P["Running orders database"] --> D["pg_dump"]
    D --> A["Backup archive"]
    A --> O["Off-host storage"]
    O --> R["Restore test database"]
    R --> Q["Verify order 1042"]
```
1. **Running orders database** supplies the schema and rows without requiring you to copy its live files.
2. **pg_dump** reads a consistent view of the database and writes **Backup archive**, a file that `pg_restore` can process.
3. **Backup archive** is copied to **Off-host storage** so loss of the Docker host does not also destroy the only backup.
4. **Off-host storage** supplies the archive for **Restore test database**, a separate database that lets you exercise recovery without touching live orders.
5. **Restore test database** runs **Verify order 1042** to check meaningful data, not just whether the restore command exited successfully.

These commands produce and test a backup on the exercise host. For a real recovery drill, move a successfully completed archive to separate storage and test with a copy retrieved from there. Shell redirection can leave a partial file if `pg_dump` fails; do not publish or rotate it into your backup set until the command succeeds.

```bash
docker exec orders-db pg_dump -U postgres \
  --format=custom --dbname=orders > orders.dump

docker exec orders-db createdb -U postgres orders_restore

docker exec --interactive orders-db pg_restore \
  --exit-on-error -U postgres --dbname=orders_restore < orders.dump

docker exec orders-db psql -v ON_ERROR_STOP=1 \
  -U postgres -d orders_restore \
  -c 'SELECT id, status FROM orders WHERE id = 1042'
```

A dump of `orders` is a database backup, not a backup of every role or other database on the server. Plan those separately if your recovery depends on them. Decide how much recent data you can afford to lose and how long you can afford to be down. A nightly dump cannot recover an order written after that dump. If that gap is unacceptable, plan for more frequent backups or for point-in-time recovery using a physical backup and archived WAL.

Under write load, monitor available space and the time it takes PostgreSQL to flush changes. When flushes slow down, commits take longer. The Java service holds database connections longer, other requests wait for connections, and timeouts can surface in the service before the database stops accepting connections. A backup written onto the same busy filesystem can add I/O or consume the space the database needs. A named volume has no automatic capacity guarantee simply because it has a name.

```bash
docker exec orders-db df -h /var/lib/postgresql
docker exec orders-db df -i /var/lib/postgresql
```

The first command checks free space on the filesystem covering the mount. The second checks free *inodes*, filesystem records used to represent files and directories on filesystems that report them. A filesystem can exhaust those records while still reporting free bytes. These checks can detect capacity pressure; they do not measure write latency or prove the storage is healthy.

Permissions are a separate failure mode. A process accesses mounted files as a numeric user ID and group ID. With a bind mount, a directory writable by your host login may not be writable by the database process. Check ownership, permissions, and the way the deployment maps container users to host users. Do not solve a mismatch with permissions that let every local user modify the data. For a configuration file that the Java process only needs to read, specify a read-only bind mount instead of granting the container write access.

```bash
# Use this mount option when starting the Java container.
--mount type=bind,source="$PWD/application.yml",target=/config/application.yml,readonly
```

For that bind mount, run Docker on a daemon that can see the source path, and make sure the Java service is configured to read the target file. A read-only mount restricts writes through that mapping; it does not stop a host process from changing the source file.

**Key points**
- Take database-aware backups and prove you can restore them from separate storage.
- Monitor space and write latency; a healthy port can hide a storage bottleneck.
- Fix mount permissions at the ownership or identity boundary, not by granting universal write access.

## What Volumes Are NOT

```mermaid
flowchart LR
    V["Named volume"] -->|"Does not supply"| B["Independent backup"]
    V -->|"Does not supply"| M["Database version migration"]
    V -->|"Does not supply"| W["Multiwriter coordination"]
```
1. **Named volume** keeps files separate from the container, but it does not supply **Independent backup**. Deletion, corruption, or loss of the disk can still destroy those files.
2. **Named volume** preserves the bytes already written, but it does not supply **Database version migration**. A replacement must still be able to open the on-disk database format.
3. **Named volume** can be mounted by more than one container, but it does not supply **Multiwriter coordination**. The software using the files must define who may read and write them.

### A Backup

Removing a named volume is a storage deletion, not a container cleanup. Docker ordinarily refuses to remove a volume referenced by a container, including a stopped container. Once nothing references it, that protection no longer applies. A backup gives you an independent recovery copy; the volume is the live copy.

The following wrong example illustrates the difference. The volume deletion is never needed to replace the database container.

```bash
# Wrong for a deployment: this discards the database after the final container is removed.
docker stop orders-db
docker rm orders-db
docker volume rm orders-pgdata
```

To retire a real volume, verify the exact name, check which containers reference it, and confirm you have a tested recovery copy or an explicit decision to discard the data. Run `docker ps -a --filter volume=orders-pgdata` to include stopped containers in that check.

### A Database Upgrade

Changing the PostgreSQL major version is not an ordinary container replacement. Reattaching a volume does not convert the on-disk format. An existing data directory can be rejected by the new server. A change in image layout can also point the replacement at a different subdirectory and cause it to initialize a fresh database instead. In that case, startup can succeed while your orders appear missing.

Choose an upgrade method PostgreSQL supports, such as a logical dump and restore or `pg_upgrade` where appropriate. Keep the old volume untouched until you have verified the upgraded database. Use your Java service to exercise reads and writes against the upgraded data before retiring the original.

### A Shared Database Server

Two Java service replicas can send requests to one PostgreSQL server. That server coordinates their concurrent SQL transactions. Two PostgreSQL server containers mounting the same writable data directory are a different design: they would be trying to manage the same physical database files. Do not use a second mount as a scaling or failover mechanism.

If you need availability across hosts, choose database replication, which maintains separate copies of the data under a protocol that controls how changes move between servers. The default local volume does not follow a container from one host to another. Creating `orders-pgdata` on a second host gives you the same name, not the same data.

**Key points**
- Container replacement should not delete the named volume.
- Database format upgrades need a database-aware migration plan.
- A shared mount is neither database replication nor coordination between writers.

## Putting It All Together

A repeatable deployment should declare its storage dependency, not rely on someone remembering a flag. Docker Compose describes container settings in a file. Here the database declaration refers to an *external volume*: Compose expects it to exist and does not manage its lifecycle. An external volume can still use the local driver. “External” describes who owns the volume lifecycle, not where its bytes live.

```yaml
services:
  db:
    image: postgres:18
    environment:
      POSTGRES_DB: orders
      POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD}"
    ports:
      - "127.0.0.1:5432:5432"
    volumes:
      - type: volume
        source: orders-data
        target: /var/lib/postgresql

volumes:
  orders-data:
    external: true
    name: orders-pgdata
```

In this `compose.yml`, `orders-data` is the key used inside the file; `orders-pgdata` is the actual Docker volume name. The explicit name lets you reuse the volume from the exercise. A typo that points to a nonexistent external volume should stop deployment instead of silently creating a new volume. That safeguard does not catch a typo that points to a different volume that already exists. Verify the data too.

```mermaid
flowchart LR
    J["Stop Java service and other database writers"] --> S["Stop old orders-db"]
    S --> M["Start Compose db"]
    M --> C["Check mount and database"]
    C -->|"Expected mount and row verified"| A["Run Java smoke test before reopening writes"]
    C -->|"Mount, readiness, or data check fails"| H["Keep application traffic stopped and investigate"]
```
1. **Stop Java service and other database writers** prevents them from reconnecting to the replacement before you verify it.
2. **Stop old orders-db** shuts down the original database before the replacement mounts its data and frees host port `5432`.
3. **Start Compose db** uses the declared external `orders-pgdata` volume and mounts it at the configured target.
4. **Check mount and database** verifies the volume mapping, waits for readiness, confirms the active data directory, and reads the known order.
5. Only after those checks pass, run a read-only Java smoke test with automatic schema changes disabled. If a check fails, keep application traffic stopped and investigate before allowing migrations or writes.

Use the following commands to move the exercise to Compose. The existing standalone container must still be present and the exercise volume must still contain `1042`. No copy is needed because both deployments use the same daemon and volume.

```bash
docker stop orders-db
docker rm orders-db

docker compose up -d db

db_container_id="$(docker compose ps -q db)"
docker inspect "$db_container_id" --format '{{json .Mounts}}'

docker compose exec -T db pg_isready -h 127.0.0.1 -U postgres -d orders
```

Once the server is ready, run `docker compose exec -T db psql -v ON_ERROR_STOP=1 -U postgres -d orders -At -c 'SHOW data_directory'`. Confirm that the expected volume covers the returned path, then run the verification query. Keep the Java service and other writers stopped until these checks pass. Use a known business record or a deployment-specific check in a real system; a table count alone may not distinguish the right database from a stale copy.

```bash
docker compose exec -T db psql -v ON_ERROR_STOP=1 \
  -U postgres -d orders -At \
  -c 'SELECT id, status FROM orders WHERE id = 1042'
```

The strongest signal is that the service can read the same committed business data after a replacement. If it cannot, do not start by deleting the volume or rerunning initialization. Compare the volume name, mount target, actual data directory, and database name first. Those checks distinguish a misplaced mount from data that really has been lost.

**Key points**
- Give durable storage a stable name and declare the mount target with the deployment.
- Use an external Compose volume when its lifecycle is managed separately from the stack.
- Verify a known business record after replacement, then test through the Java service.
