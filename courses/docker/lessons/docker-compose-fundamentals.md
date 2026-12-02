# Docker Compose Fundamentals

You join the checkout team and start the Java service. It cannot reach PostgreSQL. The setup notes name the database but leave out the port and password. A teammate sends you a command that works on their laptop.

The next day, the command fails because the database container already exists. You could remove it, but you entered test orders yesterday and don't know where they went.

The team replaces those commands with `compose.yaml`. It records how to run checkout and PostgreSQL, which address each caller uses, and where PostgreSQL keeps its files.

Now you can start the stack, wait for the Java endpoint to answer, and replace both containers without losing the orders. You have a repeatable setup and a way to prove it works.

**Docker Compose is a Docker CLI plugin that reads a multi-container application definition and asks Docker Engine to create, start, update, and remove its resources as a named project.**

## From Shell Commands to a Project

An **image** packages the files and defaults needed to start a program. A **container** is an instance of an image with its own configuration and writable layer. A Compose **service** describes how to run containers for a role such as `app` or `db`. You can replace a container without changing what the service is called.

A **project** groups the resources Compose manages together. A **network** lets containers communicate, and a **named volume** is Docker-managed storage that can outlive a container. Checkout needs both: a way to reach PostgreSQL and a place for PostgreSQL to keep its files.

```mermaid
flowchart LR
    File["compose.yaml"] --> Project["checkout project"]
    Project --> App["app service"]
    Project --> Db["db service"]
    Project --> Net["default network"]
    Project --> Vol["checkout-data volume"]
    App --> Net
    Db --> Net
    Db --> Vol
```
1. `compose.yaml` defines the `checkout project`. The file itself runs nothing.
2. The `checkout project` groups the `app service` and `db service`, so you can start or inspect them together.
3. The project also owns the `default network` and `checkout-data volume`. Docker sees project-scoped names such as `checkout_default` and `checkout_checkout-data`.
4. The `app service` and `db service` attach their containers to the `default network`. Checkout can reach PostgreSQL there without exposing a database port on your laptop.
5. The `db service` mounts the `checkout-data volume`. A replacement database container can mount the same files.

Use Compose when the interaction between programs is what you need to test. A Java unit test doesn't need a database container. An endpoint that must execute SQL against PostgreSQL does. The Compose file makes that setup reviewable instead of leaving it in someone's shell history.

**Key points**
- A service is a definition; a container is an instance of it.
- Project names group resources; networks and volumes serve different purposes.
- Containers can be replaced without deleting data stored on a named volume.

## Build and Run Checkout

The Java endpoint counts rows in `checkout_orders`. Unlike a static `/hello` endpoint, a successful count shows that HTTP worked, the application authenticated to PostgreSQL, and the table was available.

```mermaid
flowchart LR
    Client["Host client"] --> Port["127.0.0.1:8080"]
    Port --> App["app:8080"]
    App --> Db["db:5432"]
    Db --> Vol["checkout-data"]
```
1. `Host client` sends an HTTP request to `127.0.0.1:8080` on your computer.
2. `127.0.0.1:8080` is the published host address and port. Docker forwards the connection to `app:8080` inside the container.
3. `app:8080` handles the request and opens or reuses a separate connection to `db:5432` on the project network.
4. `db:5432` serves the query. PostgreSQL stores its database files on `checkout-data`, even when it can answer an individual query from memory.

Start in an empty directory with Java 25, Maven 3.9 or later, Docker with Compose, and `curl`. Use released baselines for the lab: Spring Boot `4.0.0` and the official `postgres:18` image. The lab doesn't require the course's `4.2.0` parent or a `postgres:19` tag to resolve. If you try a different PostgreSQL major later, use a fresh volume or plan a database upgrade; changing the image tag does not upgrade the files.

Save this as `pom.xml`. The Maven plugin packages the application and its runtime dependencies into one executable JAR.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.0.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>checkout</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jdbc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.postgresql</groupId>
            <artifactId>postgresql</artifactId>
            <scope>runtime</scope>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Put `CheckoutApplication.java` and `OrderCountController.java` in `src/main/java/com/example/checkout/`. `JdbcClient` is Spring's API for running SQL through the application's configured database connection.

```java
package com.example.checkout;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CheckoutApplication {
    public static void main(String[] arguments) {
        SpringApplication.run(CheckoutApplication.class, arguments);
    }
}
```

```java
package com.example.checkout;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderCountController {
    private final JdbcClient database;

    public OrderCountController(JdbcClient database) {
        this.database = database;
    }

    @GetMapping("/orders/count")
    public long countOrders() {
        return database.sql("select count(*) from checkout_orders")
                .query(Long.class)
                .single();
    }
}
```

Save `src/main/resources/application.yml`. A **connection pool** keeps database connections available for reuse; the Hikari setting below limits how long a caller waits to borrow one, in milliseconds. The password placeholder will be resolved from a file, not an environment variable.

```yaml
spring:
  datasource:
    url: "${CHECKOUT_DB_URL}"
    username: "${CHECKOUT_DB_USER}"
    password: "${checkout-db-password}"
    hikari:
      connection-timeout: 2000
  sql:
    init:
      mode: always
```

Save `src/main/resources/schema.sql`. Boot runs it at startup. `if not exists` makes a second start safe for this example; it doesn't migrate an existing table.

```sql
create table if not exists checkout_orders (
    id bigint generated always as identity primary key
);
```

Save this `Dockerfile` at the project root. Maven runs on the host; the image build copies the finished JAR. Install `curl` in the image so the application's readiness check has an HTTP client to run.

```dockerfile
FROM eclipse-temurin:25-jre-noble
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY image-input/app.jar app.jar
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

The **build context** is the set of local files the builder can use. Save `.dockerignore` so the build can see the staged JAR but not your repository or password file.

```dockerignore
*
!image-input/
image-input/*
!image-input/app.jar
```

Save `compose.yaml` beside the `Dockerfile`. A **health check** is a command Engine runs periodically inside a container. The database check tests whether PostgreSQL accepts TCP connections. The application check calls the same endpoint you'll call from the host. A **Compose secret** grants a service access to a value as a mounted file; the services below both read from `/run/secrets/checkout-db-password`.

```yaml
name: checkout

services:
  app:
    build: .
    ports:
      - "127.0.0.1:${CHECKOUT_HTTP_PORT:-8080}:8080"
    cpus: 1.0
    mem_limit: "512m"
    environment:
      CHECKOUT_DB_URL: "jdbc:postgresql://db:5432/checkout" # Use project DNS.
      CHECKOUT_DB_USER: "checkout"
      SPRING_CONFIG_IMPORT: "configtree:/run/secrets/"
      JAVA_TOOL_OPTIONS: "-Xmx256m"
    secrets:
      - checkout-db-password
    depends_on:
      db:
        condition: service_healthy # Wait for PostgreSQL before starting Java.
    healthcheck:
      test: ["CMD", "curl", "-fsS", "--max-time", "2", "-o", "/dev/null", "http://127.0.0.1:8080/orders/count"]
      interval: 2s
      timeout: 3s
      retries: 30

  db:
    image: postgres:18
    restart: unless-stopped
    environment:
      POSTGRES_DB: "checkout"
      POSTGRES_USER: "checkout"
      POSTGRES_PASSWORD_FILE: "/run/secrets/checkout-db-password"
    secrets:
      - checkout-db-password
    volumes:
      - "checkout-data:/var/lib/postgresql"
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "checkout", "-d", "checkout"]
      interval: 2s
      timeout: 3s
      retries: 30

secrets:
  checkout-db-password:
    file: ./.secrets/checkout-db-password

volumes:
  checkout-data:
```

Add these entries to `.gitignore` before creating the local password. The disposable value below is for this lab only. Create it once; keep using the same file with the initialized database.

```gitignore
/.secrets/
/.env/
/image-input/
/target/
```

```bash
mkdir -p .secrets image-input
chmod 700 .secrets
(umask 077; printf '%s' 'checkout-local-only' > .secrets/checkout-db-password)
chmod 0444 .secrets/checkout-db-password

mvn -DskipTests package &&
  cp target/checkout-0.0.1-SNAPSHOT.jar image-input/.app.jar.tmp &&
  mv image-input/.app.jar.tmp image-input/app.jar &&
  docker compose config --quiet &&
  docker compose up --build --wait --wait-timeout 120 &&
  curl -fsS http://127.0.0.1:8080/orders/count
```

On a fresh volume, the expected response is `0`. `--wait` starts the stack in the background and waits for services to be running or, when they have a health check, healthy. Here both services have checks. The chained `curl` runs only after that wait succeeds, and it additionally tests the published host port. If startup fails, run `docker compose ps -a` and `docker compose logs db app` before changing the configuration.

**Key points**
- `build` builds an image from local inputs; `image` names an image to run.
- The database health check gates startup; the HTTP health check makes `--wait` useful for Java readiness.
- Mount the password as a file and pass only its location in container configuration.

## Under the Hood

Compose interprets the files and coordinates startup. Docker Engine is the background process that owns the containers, runs health checks, and keeps the stack running after the startup command exits. Follow the successful path from `depends_on` in the file to the first working order count.

```mermaid
sequenceDiagram
    participant CLI as Compose
    participant Eng as Engine
    participant Db as db
    participant App as app
    CLI->>CLI: Resolve service model
    CLI->>Eng: Prepare images and resources
    CLI->>Eng: Create containers
    CLI->>Eng: Start db
    Eng->>Db: Run image entrypoint
    par Engine checks db
        Eng->>Db: Run pg_isready over TCP
        Db-->>Eng: Probe exit status
    and Compose waits for db
        CLI->>Eng: Inspect db health
        Eng-->>CLI: Recorded health
    end
    CLI->>Eng: Start app after db is healthy
    Eng->>App: Run Java
    App->>Db: Run schema.sql
    Eng->>App: Probe HTTP readiness
    App->>Db: Query order count
    App-->>Eng: Probe exit status
    CLI->>Eng: Inspect service status
    Eng-->>CLI: Both services healthy
```
1. `Compose` resolves the service model: it substitutes variable values, combines the selected files, and builds a dependency graph. The `app` entry records an edge to `db` with a healthy condition. This work happens before any Java process starts.
2. `Compose` coordinates the app image build and asks `Engine` to prepare the database image, project network, and volume as needed. It then asks `Engine` to create the service containers. Creation records settings such as commands, mounts, and port bindings; it does not run the programs.
3. `Compose` requests that `Engine` start `db`. `Engine` runs the image entrypoint. On an empty volume the entrypoint initializes the database files before starting PostgreSQL for normal use.
4. `Engine` runs `pg_isready` inside `db` and records the exit status. Independently, `Compose` inspects that recorded health. Compose does not run the probe itself, and its inspections need not line up with each probe.
5. After observing healthy `db`, `Compose` asks `Engine` to start `app`. `Engine` runs Java from the image entrypoint. Spring Boot reads the mounted secret through `configtree:`, configures the data source, and runs `schema.sql` before serving requests.
6. `Engine` runs the HTTP probe inside `app`. The diagram shows the successful check; earlier checks can fail while Java starts. The endpoint queries `db`, and `curl` reports success to `Engine` when it gets a successful response.
7. `Compose` inspects the services for `--wait`. Once both are healthy, the command exits. `Engine` keeps running the containers and their probes.

The two database checks answer different questions. `pg_isready -h 127.0.0.1` tests the TCP listener inside `db`, not a Unix socket, which is a local connection path. On a fresh data directory the image can run a temporary socket-only PostgreSQL server for setup after `initdb`. The TCP check doesn't mistake that server for the final listener. Even a healthy TCP probe says nothing about whether checkout can authenticate from `app` or read the table.

Inside the project network, Docker's built-in DNS resolves the service name `db` to the database container's address. The PostgreSQL JDBC driver connects there on port `5432`; it never uses the published HTTP port. At request time, a Tomcat request thread calls the controller. `JdbcClient` runs the query through `JdbcTemplate` using a connection from the `HikariDataSource` pool. The thread waits for the result, and the connection returns to the pool when the operation is done. Compose is not in that request path.

Compose also needs to recognize an existing stack when you run `up` again. Docker labels are key-value metadata; Compose puts `com.docker.compose.project` and `com.docker.compose.service` on its service containers. It uses project identity to find existing resources and can recreate a service container when its configuration or image changes. The named volume remains a separate Engine object.

### See It Yourself

Ask Compose for the database container ID, then inspect the Engine's recorded state. Compare the latest probe results with the startup logs. The network inspection shows which containers joined the project's network.

```bash
db_id=$(docker compose ps -q db)
docker inspect --format '{{json .State.Health}}' "$db_id"
docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$db_id"
docker compose logs --timestamps db app
docker network inspect checkout_default
```

**Key points**
- Compose resolves the model and gates startup; Engine runs the programs and records health.
- A TCP probe, successful database authentication, and a working HTTP request prove different things.
- Project labels identify resources; service names resolve addresses on the project network.

## Laptop, CI, and Runtime Failures

Keep the shared stack in `compose.yaml`. Put laptop-only conveniences in an **override file**, a second Compose file that adds or changes settings. A **profile** selects optional services; it does not change how Spring configures the JVM application.

```mermaid
flowchart TD
    Shell["Shell environment"] --> Port["Resolved host port"]
    Inputs[".env or --env-file"] --> Port
    Port --> Model["Merged service configuration"]
    Base["compose.yaml"] --> Model
    Extra["compose.override.yaml"] --> Model
    Model --> Runtime["Container environment"]
    EnvFile["Service env_file"] --> Runtime
```
1. `Shell environment` supplies the `Resolved host port` if it defines `CHECKOUT_HTTP_PORT`; it wins over file values.
2. Otherwise `.env or --env-file` supplies the value. In this project directory, `--env-file` selects a file instead of the default `.env`.
3. The `Resolved host port` fills in the port mapping from `compose.yaml`. Compose substitutes values in each file before merging into `Merged service configuration`.
4. `compose.override.yaml` adds laptop settings to `Merged service configuration` when you use the default file selection.
5. `Merged service configuration` supplies explicit `environment` entries to the `Container environment`. The `Service env_file` supplies container variables too, but explicit `environment` entries win for the same key.

### Choose What Runs Where

For the optional laptop setup, save this as `compose.override.yaml`. The DB port will be reachable only on host loopback. `db-check` is a one-off diagnostic that checks the database from another container. The `develop.watch` rule names the finished build input to watch; you'll use it in the final section.

```yaml
services:
  app:
    env_file: ./dev.container.env
    environment:
      SPRING_APPLICATION_NAME: "checkout-dev" # Overrides the env_file entry.
    develop:
      watch:
        - action: rebuild
          path: ./image-input

  db:
    ports:
      - "127.0.0.1:15432:5432"

  db-check:
    image: postgres:18
    profiles: ["tools"]
    entrypoint: ["pg_isready"]
    command: ["-h", "db", "-U", "checkout", "-d", "checkout"]
    depends_on:
      db:
        condition: service_healthy
```

Save these three small files as indicated. Only `dev.container.env` populates a service's environment. The other two supply values for Compose substitution, including the host port; they don't automatically pass those variables to Java.

```bash
# .env
CHECKOUT_HTTP_PORT=8080
```

```bash
# ci.env
CHECKOUT_HTTP_PORT=8082
```

```bash
# dev.container.env
SPRING_APPLICATION_NAME=checkout-from-file
```

From the project directory, with no preexisting shell value for `CHECKOUT_HTTP_PORT`, compare the rendered port mappings:

```bash
docker compose config                                                        # 8080, with override
CHECKOUT_HTTP_PORT=8083 docker compose config                                 # 8083, with override
docker compose --env-file ci.env -f compose.yaml config                       # 8082, base only
CHECKOUT_HTTP_PORT=8083 docker compose --env-file ci.env -f compose.yaml config # 8083, base only
```

With multiple `--env-file` flags, later files win over earlier ones; the shell still wins over them all. `-f compose.yaml` excludes the automatic override. To include it explicitly, use `-f compose.yaml -f compose.override.yaml`. Files merge in order, with relative paths based on the first file. Don't assume a later list replaces an earlier one: port entries can accumulate. Change the port variable when you want a different binding rather than adding a second binding by mistake.

An unqualified `up` skips `db-check` because its profile is inactive. Run `docker compose --profile tools run --rm db-check` to use it. Explicitly targeting `db-check` with `run` also activates it and brings in its declared dependency; it doesn't start every other service that might share the profile.

### Use the Address the Caller Can Reach

This example is valid YAML but wrong for the containerized application. It also drops the initial readiness gate.

```yaml
services:
  app:
    environment:
      CHECKOUT_DB_URL: "jdbc:postgresql://localhost:5432/checkout" # Wrong: app connects to itself.
    depends_on: [db] # Orders starts without waiting for readiness.
```

Use `db:5432` and `condition: service_healthy` as in the base file. To run the JAR on the host instead, use the override's published `127.0.0.1:15432` address. Stop the containerized application first so the host JVM can bind to port `8080`.

```bash
docker compose stop app
docker compose up --wait --wait-timeout 120 db

CHECKOUT_DB_URL='jdbc:postgresql://127.0.0.1:15432/checkout' \
CHECKOUT_DB_USER=checkout \
SPRING_CONFIG_IMPORT="configtree:$PWD/.secrets/" \
java -jar target/checkout-0.0.1-SNAPSHOT.jar
```

Once Java reports startup, call `curl -fsS http://127.0.0.1:8080/orders/count` from another terminal. Stop the host JVM before bringing the whole Compose stack up again. Without the override, the database has no published port and this host-JAR path will not work.

### Recover After Startup

Once both services are healthy, stop PostgreSQL deliberately to see what the startup dependency does not handle. Use the same files and variables you used to start the stack.

```bash
docker compose stop db
curl -i --max-time 5 http://127.0.0.1:8080/orders/count
docker compose up --wait --wait-timeout 120
curl -fsS http://127.0.0.1:8080/orders/count
```

The first request cannot get a fresh count while `db` is stopped. An Engine restart policy such as `unless-stopped` can restart an unexpectedly exited database container on the same Engine. It respects the deliberate stop above. It does not restart a process merely because a health check fails, fix a network partition, or repair corrupted files. `depends_on` does not pause requests or replay them when `db` returns.

Hikari can discard broken connections and establish new ones once PostgreSQL is reachable. It cannot finish an interrupted transaction. If you retry the read, retry only transient failures and set a total deadline that includes connection acquisition, query time, and delays. For example, allow at most two attempts within the request budget, with a short randomized delay if time remains. The pool's two-second acquisition timeout alone does not bound a query already in progress. Don't blindly retry an order insert: the database may have committed it before the connection broke. Use a request key with a uniqueness constraint if the write must be safely repeatable.

### Observe the JVM's Limits

The base file limits `app` to one CPU's worth of execution time and 512 MiB of memory. `-Xmx256m` caps the Java heap, not the whole process. The rest must cover thread stacks, JVM metadata, native buffers, and other memory charged to the container. HotSpot can size defaults from container limits, but those defaults don't guarantee sufficient headroom.

`deploy.resources.limits` is another place to express the same limits. If you use both forms for a service, keep the values consistent. To see what Engine actually applied, inspect the container rather than relying on the file alone.

```yaml
services:
  app:
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: "512m"
```

```bash
app_id=$(docker compose ps -q app)
docker stats --no-stream "$app_id"
docker inspect --format \
  'memory={{.HostConfig.Memory}} nanocpus={{.HostConfig.NanoCpus}} oom={{.State.OOMKilled}}' \
  "$app_id"
```

Under CPU pressure, the cap can throttle the JVM and increase latency. Under memory pressure, Linux can kill the JVM before Java logs an exception. Conversely, Java can throw `OutOfMemoryError` on heap exhaustion without Engine reporting an OOM kill. Check `OOMKilled` on the failed container before removing it; exit code `137` is consistent with `SIGKILL` but does not prove that a signal or an OOM kill occurred. The polling count is fine for this empty-table lab, but use a cheap, bounded readiness check for a real workload.

**Key points**
- Shell values win for interpolation; service `env_file` populates the container environment.
- Use overrides for settings and profiles for optional services.
- Engine restarts processes; the application owns connection recovery and safe retries.
- Inspect applied CPU and memory limits; the Java heap is only part of container memory.

## What Docker Compose Is NOT

```mermaid
flowchart LR
    Project["Compose project"] --> Host["One Engine"]
    Project --> Data["Volume attachment"]
    Project --> Secret["Secret file mount"]
```
1. `Compose project` targets `One Engine` for the invocation. That Engine can be remote, but Compose does not distribute services across machines.
2. `Volume attachment` gives the project a place to keep database files across container replacement. It is not a second copy of those files.
3. `Secret file mount` gives selected services access to a file. It is not a system for issuing, auditing, or rotating credentials.

### Not a Multi-Host Scheduler

A **scheduler** decides where workloads run across machines. If the Engine hosting checkout goes down, Compose doesn't relocate the application or database. Even on one healthy host, a second app container can't bind the same fixed host port. Single-host Compose can be a reasonable choice when you can tolerate that host's downtime and have a recovery plan.

### Not a Backup

A **backup** is a separate, recoverable copy. A volume survives ordinary container replacement but cannot undo bad SQL or recover a lost disk. Choose the cleanup command that matches your intent:

```bash
docker compose down             # Keep the database volume.
docker compose down --volumes   # Delete the database volume and its data.
```

### Not a Secret Manager

The file mount keeps the password out of the Java process environment, the environment configured by Compose for both containers, and normal `docker compose config` output. Boot reads the file as a property, and PostgreSQL's image receives a path through `POSTGRES_PASSWORD_FILE`. The image entrypoint can export the value in its own process environment when processing `_FILE`. If policy forbids that too, provision the database credential separately and have the application read it from a mounted file or an external secret manager.

The local file is still plaintext. Restrict who can read it and who can access Docker. Replacing the file does not change the PostgreSQL role password on an initialized volume. To keep the data, rotate the role password in PostgreSQL and update and restart clients in a coordinated change.

**Key points**
- Compose does not relocate workloads when the host fails.
- Volume retention and restorable backups solve different problems.
- A file mount avoids exposing the value in rendered Compose configuration; it does not manage rotation.

## Putting It All Together

Run a full replacement before sharing the setup. Keep the same project name, files, and port settings throughout. The goal is to prove the data survived, not just that two new containers started.

```mermaid
flowchart LR
    Start["Read initial count"] --> Insert["Insert one order"]
    Insert --> Remove["Remove containers"]
    Remove --> Restart["Start new containers"]
    Restart --> Verify["Read retained count"]
```
1. `Read initial count` records the starting value from the Java endpoint.
2. `Insert one order` writes a test row directly to PostgreSQL.
3. `Remove containers` uses `down` without `--volumes`, leaving the database files intact.
4. `Start new containers` mounts the same volume, and the startup SQL leaves the existing table in place.
5. `Read retained count` confirms that the replacement containers can read the initial rows plus the test row.

Run this with the Compose stack healthy and the default host port. `exec` runs a command in the existing database container; `-T` disables terminal allocation for the script.

```bash
before=$(curl -fsS http://127.0.0.1:8080/orders/count) &&
  docker compose exec -T db psql -U checkout -d checkout \
    -v ON_ERROR_STOP=1 \
    -c 'insert into checkout_orders default values;' &&
  docker compose down &&
  docker compose up --wait --wait-timeout 120 &&
  after=$(curl -fsS http://127.0.0.1:8080/orders/count) &&
  test "$after" -eq "$((before + 1))"
```

For the edit-run loop, use the optional override and start Compose Watch in one terminal:

```bash
docker compose up --build --wait --wait-timeout 120 &&
  docker compose watch --no-up app
```

After editing Java, package and publish the finished JAR in another terminal:

```bash
mvn -DskipTests package &&
  cp target/checkout-0.0.1-SNAPSHOT.jar image-input/.app.jar.tmp &&
  mv image-input/.app.jar.tmp image-input/app.jar
```

The rename gives Watch a complete JAR, not a file Maven is still writing. The `rebuild` rule rebuilds the image and replaces `app`; it does not compile Java or hot-reload it. Expect a brief interruption while the new container starts. A plain `docker compose restart app` would instead reuse the old image and settings.

Stop Watch before tearing down the stack. Use `docker compose down` to free the host port while keeping the data. For parallel checkouts, assign different project names and distinct host bindings for every published port, including PostgreSQL's port when the laptop override is enabled. Project scoping does not isolate host ports.

**Key points**
- Verify persistence by replacing containers and reading through the Java endpoint again.
- Watch reacts to the staged artifact; Maven still builds it.
- Use `up` to apply configuration or image changes; `restart` reuses the existing container.
