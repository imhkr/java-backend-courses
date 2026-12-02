# Spring Boot Docker Compose Support

You run the orders API from your IDE. It builds, but PostgreSQL cannot start: another project already uses port `5432` on your machine. You change the database port to `55432`, edit the JDBC URL, and leave the next developer to work out which number is free on their machine.

Instead, let Docker pick a free port. PostgreSQL still listens on `5432` inside its container. Docker publishes that port by forwarding traffic from an assigned port on your machine to the container.

A Compose file describes the containers that belong together. Your Java process runs outside that group, so it needs the port Docker published, not the address one container would use to reach another.

With the Compose integration on your development classpath, you run the API from your IDE as before. Spring Boot finds the project's PostgreSQL container, starts it if needed, and configures JDBC with the address Docker assigned. You keep your debugger and stop editing the URL.

**Spring Boot Docker Compose support is a development-time integration that can start and stop a Compose project and provide application connection settings for its running services.**

## The Problem It Solves

A Compose *service* is a named recipe for running containers. This lesson calls its database service `postgres`. The Compose project groups that service with its network and storage. Docker can allocate a different published port for each project, even when every PostgreSQL container listens on `5432`.

A *service connection* supplies typed settings to Spring Boot for a particular dependency. For JDBC, those settings are a URL, username, and password. *Auto-configuration* is Boot's conditional setup of application infrastructure. Here it uses those settings to configure a `DataSource`, the object from which the application obtains database connections.

```mermaid
flowchart LR
    F["Compose file"] --> C["Docker Compose"]
    C --> D["PostgreSQL container"]
    C --> P["Published port"]
    P --> B["JDBC connection details"]
    B --> A["Orders API"]
    A --> P
    P --> D
```

1. **Docker Compose** reads the **Compose file** and starts or reuses the **PostgreSQL container**.
2. **Docker Compose** arranges the **Published port**. The file specifies container port `5432` without reserving a particular host port.
3. Boot combines the **Published port** with the database name and credentials from the service configuration to produce **JDBC connection details**.
4. The **Orders API** gets a `DataSource` configured from the **JDBC connection details**. Its Java code does not carry the assigned port.
5. When the **Orders API** runs SQL, the JDBC driver connects to the **Published port**. Docker forwards traffic to the **PostgreSQL container**. Boot's Compose integration is not in the query path.

Starting containers and discovering their addresses are separate jobs. Boot can do both, or you can run `docker compose up -d` yourself and let Boot discover what you started. If you turn off the integration entirely, Docker can still run the database, but you must supply its address and credentials to the application.

**Key points**
- Container port `5432` stays fixed while Docker chooses a free host port.
- A service connection supplies settings to auto-configuration; it does not forward SQL.
- Decide who starts the database separately from how the application finds it.

## Build the Local Orders API

Use a Java 25 JDK, Maven, and a running Docker daemon with the Compose plugin. Run commands from the directory that will contain both `pom.xml` and `compose.yaml`. Set that same working directory in your IDE.

```bash
java -version
mvn -version
docker info
docker compose version
```

### Choose a Released Baseline

The runnable example pins Spring Boot `4.0.0` and PostgreSQL `18`. These are baseline versions for the walkthrough, not recommendations to deploy an unpatched release. Do not make the first run depend on the Boot `4.2.0` artifact or the `postgres:19` image being available. The example uses the Boot 4 MVC starter. If you adapt it to Boot 3, use a Boot 3 release that supports your JDK and replace `spring-boot-starter-webmvc` with `spring-boot-starter-web`. Boot 3.5 is the relevant Boot 3 line for Java 25.

Save this as `pom.xml`. The MVC starter serves HTTP, the JDBC starter provides `JdbcClient`, and the PostgreSQL driver handles the database protocol. The Compose dependency is optional so other Maven projects do not inherit it. The Boot Maven plugin excludes Compose support from the repackaged archive by default; use `spring-boot:run` for this walkthrough.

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
    <artifactId>orders</artifactId>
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
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-docker-compose</artifactId>
            <optional>true</optional>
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

### Publish a Port Without Choosing Its Number

Save this as `compose.yaml`. The port mapping binds to IPv4 loopback, so clients on your machine can connect without exposing the port on all host interfaces. The empty field between the two colons leaves the host port for Docker to choose.

```yaml
services:
  postgres:
    image: postgres:18
    environment:
      POSTGRES_DB: orders
      POSTGRES_USER: orders
      POSTGRES_PASSWORD: orders-local-only
    ports:
      - "127.0.0.1::5432" # Docker assigns the host port.
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "orders", "-d", "orders"]
      interval: 2s
      timeout: 3s
      retries: 20
    volumes:
      - orders-data:/var/lib/postgresql # Official PostgreSQL 18+ image layout.
volumes:
  orders-data:
```

A *health check* is a command Docker runs inside the container to assess the service. `pg_isready` checks whether PostgreSQL accepts connections. The `-h 127.0.0.1` flag uses TCP inside the container, avoiding a false signal from the temporary Unix-socket-only server used during initialization. It does not verify the application's password, the published host path, or the existence of tables.

The named volume `orders-data` is Docker-managed storage that survives a normal stop or container removal. With the official PostgreSQL 18 and newer images, mount `/var/lib/postgresql` as shown. If you use the official `postgres:17` image instead, change the mount to `orders-data:/var/lib/postgresql/data` and start with a separate volume. Changing only the tag can leave the actual data directory outside your named mount; pointing a different major version at existing database files is not an upgrade procedure.

Save this as `src/main/resources/application.yml`. The setting makes ownership explicit: Boot starts a stopped project and stops it on orderly shutdown if it started it.

```yaml
spring:
  application:
    name: orders
  docker:
    compose:
      lifecycle-management: start-and-stop
```

### Prove the Connection With One Query

Save this as `src/main/java/com/example/orders/OrdersApplication.java`. `JdbcClient` executes SQL through the configured datasource. The query needs no tables, so it checks whether the application can connect and authenticate without requiring a migration first.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}

@RestController
class DatabaseController {

    private final JdbcClient jdbcClient;

    DatabaseController(JdbcClient jdbcClient) {
        this.jdbcClient = jdbcClient;
    }

    @GetMapping("/dev/database")
    DatabaseSession database() {
        return jdbcClient.sql("""
                select current_database() as database_name,
                       current_user as user_name
                """)
                .query((resultSet, rowNumber) -> new DatabaseSession(
                        resultSet.getString("database_name"),
                        resultSet.getString("user_name")))
                .single();
    }

    record DatabaseSession(String database, String user) {
    }
}
```

```mermaid
flowchart LR
    R["Maven run"] --> A["Orders API"]
    U["curl"] --> A
    A --> J["JdbcClient"]
    J --> D["PostgreSQL"]
    D --> J
    J --> A
    A --> U
```

1. The **Maven run** loads the development dependencies and starts the **Orders API** with its datasource configured.
2. **curl** requests `/dev/database` from the **Orders API**.
3. The **Orders API** calls **JdbcClient**, which obtains a connection and sends SQL to **PostgreSQL**.
4. **PostgreSQL** returns one row to **JdbcClient**. The **Orders API** turns the mapped result into JSON and sends it back to **curl**.

Start the app in one terminal. Once it is listening, run the inspection commands in a second terminal.

```bash
mvn spring-boot:run
```

```bash
docker compose ps
docker compose port postgres 5432
curl --fail-with-body http://localhost:8080/dev/database
```

On a fresh volume, the response should contain `"database":"orders"` and `"user":"orders"`. There is no expected host port. The `port` command tells you what Docker assigned for this run. Keep this endpoint in the exercise, not in a deployed API.

**Key points**
- Run the example from the directory containing the POM and Compose file.
- Match the volume mount to the PostgreSQL image's major-version layout.
- Use a real SQL request to verify connectivity and authentication.

## Under the Hood

`SpringApplication.run` starts the process of assembling the application context, Spring's registry of managed objects. Boot discovers the database endpoint before datasource auto-configuration uses it, so the `DataSource` is configured with the published address from the outset.

```mermaid
sequenceDiagram
    participant App as App
    participant Boot as Compose support
    participant CLI as Docker CLI and Compose plugin
    participant Pool as DataSource
    participant DB as Postgres
    App->>Boot: Publish ApplicationPreparedEvent
    Boot->>CLI: List running project containers with docker compose ps
    CLI-->>Boot: Return running container IDs
    opt No services running and start allowed
        Boot->>CLI: Run configured start command
        CLI->>DB: Start via Docker daemon
        Note over CLI,DB: Default up includes --wait
        CLI-->>Boot: Return from start command
        Boot->>CLI: List running project containers again
        CLI-->>Boot: Return running container IDs
    end
    Boot->>CLI: Inspect the running PostgreSQL container with docker inspect
    CLI-->>Boot: Return container metadata
    opt No Docker health check and Boot TCP fallback enabled
        Boot->>DB: Probe published port
    end
    Boot-->>App: Register JDBC details in the application context
    App->>Pool: Configure pool during refresh
    App->>Pool: Borrow connection for request
    opt New physical connection needed
        Pool->>DB: Connect via JDBC driver
    end
    Pool-->>App: Return JDBC connection
    App->>DB: Execute SQL via JDBC driver
    DB-->>App: Return query result
```

1. **App** publishes the prepared event. **Compose support** handles it before Spring refreshes the context and creates the datasource.
2. **Compose support** uses `docker compose ps` to find running containers for this project, not every database on the machine. It uses `docker inspect` to read the running containers’ metadata.
3. If no services are running and the lifecycle allows startup, **Compose support** invokes the start command. Boot’s default `up` invocation includes `--detach` and `--wait`, so Compose starts **Postgres** through the Docker daemon and waits for services to be running or healthy before returning. Boot then discovers the running containers. If services were already running, it skips the start command and uses the initial discovery.
4. When **Postgres** has a Docker health check, **Compose support** skips its fallback TCP probe. Without such a check, it can test the published port if the fallback is enabled. This separate TCP check is not the Compose CLI’s `--wait`.
5. **Compose support** registers JDBC details with **App**, which configures the **DataSource** during context refresh.
6. On a request, **App** borrows a connection from the **DataSource**. The **DataSource** returns an available connection or uses the driver to open a physical connection to **Postgres** when needed.
7. **App** executes SQL over that JDBC connection. **Postgres** returns the result through the driver; the **Compose CLI** is not involved.

### Project Discovery and Startup

`DockerComposeListener` handles `ApplicationPreparedEvent`. At this point the environment and context exist, but context refresh, when Spring processes configuration and creates application objects, has not happened. `DockerComposeLifecycleManager` handles the Compose work. It uses the path from `spring.docker.compose.file` when supplied; otherwise it searches the working directory for a supported Compose filename.

Boot launches the Docker CLI as a separate operating-system process. A Java startup thread waits for the startup work; PostgreSQL runs in a container managed by the daemon, not on a Java thread. An image pull, a slow daemon, or database recovery can therefore delay the application before it accepts an HTTP request.

The default **start command** is `up`. That setting selects the Compose subcommand, not the full argument vector. Boot adds `--detach` and `--wait` to the default `up` invocation. Use `spring.docker.compose.start.arguments` for additional options such as `--wait-timeout`. Don't treat every invocation as a fresh `up --wait`: if Boot sees running services, it does not issue a start command to reconcile the project. If Redis is running but PostgreSQL was stopped, inspect the project and run `docker compose up -d` yourself rather than expecting Boot to repair the missing service.

### Readiness Is Not Authentication

There are two places a wait can happen. On the Compose side, `up --wait` explicitly asks Compose to wait for services to be running or, where they have health checks, healthy. That applies to the invocation that actually runs `up`. It does not make a later discovery-only launch wait for health in the same way.

On the Boot side, a service with a Docker health check can skip the fallback socket probe. For a service without a Docker health check, Boot can test TCP connectivity to its published ports. Label that service `org.springframework.boot.readiness-check.tcp.disable: "true"` only if you intentionally want to omit the fallback. The label supplies no replacement check. Neither a successful socket connect nor the `pg_isready` check in this lesson establishes an authenticated JDBC session.

For a database with no health check that is consistently slow to open its port, increase `spring.docker.compose.readiness.timeout`. That is Boot's readiness budget, not a way to extend a separate Compose CLI health wait or an image pull. For a slow service with a Docker health check, inspect the health-check schedule and, if using `--wait`, set the Compose wait budget explicitly. This example pins the knobs rather than relying on the defaults of a particular Boot patch:

```yaml
spring:
  docker:
    compose:
      readiness:
        timeout: 2m # Budget for Boot's readiness checks.
      start:
        command: up
        arguments: ["--wait-timeout", "120"] # Compose wait in seconds.
```

### From Metadata to the Pool

Boot represents each discovered service with a `RunningService` object. A `DockerComposeConnectionDetailsFactory` can match that service by image name, or by a service-connection label, and turn generic container metadata into client-specific settings. For the official `postgres` image, a matching factory supplies `JdbcConnectionDetails`: the JDBC URL, username, and password. Boot registers those details as a bean, an object managed by the context.

`DataSourceAutoConfiguration` uses those details in preference to equivalent `spring.datasource.*` properties when it configures the JDBC datasource. It does not rewrite the properties. With the starter and no replacement datasource, this example uses HikariCP, a pool that keeps reusable database connections. The servlet request thread blocks while it obtains a connection and waits for SQL. Startup readiness puts no bound on that request-time wait.

### See It Yourself

For a project you own, stop its services, start the app with Compose debug logging, then stop the app normally. Start Compose yourself and repeat the Maven command. The first launch can start the project; the second discovers services that are already running.

```bash
docker compose stop
mvn spring-boot:run \
  -Dspring-boot.run.arguments=--logging.level.org.springframework.boot.docker.compose=DEBUG
```

```bash
docker compose up -d --wait
mvn spring-boot:run \
  -Dspring-boot.run.arguments=--logging.level.org.springframework.boot.docker.compose=DEBUG
```

In a debugger, break in `DockerComposeListener.onApplicationEvent` to see discovery before context refresh. Then break in `DatabaseController.database` and call the endpoint. Compare the runtime datasource URL with `docker compose port postgres 5432`. The breakpoint in the controller shows that query execution uses the configured datasource and does not consult Compose.

**Key points**
- Discovery runs before context refresh; the pool is built from the resulting connection details.
- Boot’s default `up` invocation includes `--wait`; start arguments can set `--wait-timeout`.
- A Docker health check can replace the fallback TCP probe, but neither proves JDBC authentication.
- If part of a project is already running, don't rely on Boot to reconcile the rest.

## Ownership, Discovery, and Failure

Use `start-and-stop` for a project dedicated to the app. Boot uses `docker compose stop` by default when it shuts down a project it started. If Boot skips startup because it finds the project already running, it does not stop that project at shutdown. A forced process kill can skip cleanup, and a stop does not remove the containers or volumes.

```mermaid
flowchart TD
    Q["Who starts the project"] -->|One app owns it| A["start-and-stop"]
    Q -->|App starts shared services| B["start-only"]
    Q -->|Developer starts services| C["none"]
    A --> D["Boot stops the project if it started it"]
    B --> E["Services outlive the app"]
    C --> F["Boot discovers only"]
```

1. **Who starts the project** determines which lifecycle setting fits the run.
2. If one app owns it, **start-and-stop** means **Boot stops the project if it started it** on orderly shutdown. Boot does not track ownership of individual containers within that project.
3. If the app starts shared services, **start-only** means **Services outlive the app**. Assign cleanup to someone else.
4. If a developer starts the services, **none** means **Boot discovers only**. The project has to be running first; `none` does not turn off discovery.

### Start Both Services, Discover Only PostgreSQL

Save this optional addition as `compose.override.yaml` beside the base file. Compose automatically reads the default override with the base file when you invoke it without explicit `-f` options. It merges services by name: this file adds `redis`, while a `postgres` entry could amend that existing service. Do not assume a list such as `ports` is replaced; inspect the merged result.

```yaml
services:
  redis:
    image: redis:8
    ports:
      - "127.0.0.1::6379"
    labels:
      org.springframework.boot.ignore: "true" # Boot ignores Redis, not Compose.
```

```bash
docker compose config --quiet
docker compose up -d --wait
docker compose ps
```

Compose still starts Redis; the label excludes it from Boot's Compose integration. That matters when an application has a Redis client on the classpath but must use a different Redis instance, or when the container exists for another local tool. If you name a file explicitly, do not assume the default override is also loaded. Pass both files to your manual Compose invocation if you need both, and point Boot at the intended Compose configuration rather than relying on a different working directory.

Image matching and ignoring are different choices. To discover a compatible PostgreSQL image under a different repository name, set `org.springframework.boot.service-connection: postgres` under that service's `labels`. The label tells Boot which connection factory to use. It cannot make an incompatible image speak PostgreSQL or make an unpublished port reachable.

### Apply the Same Rules to Other Clients

The Spring AI PGVector starter uses a PostgreSQL datasource. To run it locally, use a PostgreSQL image with the `vector` extension available, match it as `postgres` if its image name needs the label, and publish its SQL port. The service connection supplies JDBC settings; SQL must still enable the extension in the target database, and migrations or deliberate schema initialization must create the vector store's objects. The plain image in the exercise does not supply PGVector.

Redis and Kafka use their own client connection details when the corresponding Boot integrations and supported images are present. Remove the ignore label if Boot should discover local Redis, for example for a Redis-backed vector store. For Kafka used by an ingestion pipeline, use a KRaft broker and make sure the listener address the broker advertises to the host-side client is reachable from that client. Discovering a bootstrap port does not correct an internal-only address returned later by the broker. Spring AI does not introduce a second Compose lifecycle for these dependencies.

### Fix the Layer That Failed

A wrong fix is to copy the last observed port into `application.yml` while leaving Compose discovery enabled:

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:55432/orders # Wrong: yesterday's assigned port.
```

If you want a developer to start the project but Boot to keep discovering the address, remove the URL and use this setting:

```yaml
spring:
  docker:
    compose:
      lifecycle-management: none # Keep discovery, hand ownership to the developer.
```

```bash
docker compose config --quiet
docker compose ps
docker compose logs --tail=50 postgres
docker compose port postgres 5432
```

Start with file selection and project state. Then inspect the container logs and verify the port is published. If discovery succeeds but authentication fails, check the actual database credentials. The image initializes users and passwords on an empty data directory. Changing `POSTGRES_PASSWORD` in YAML does not change the password stored in an existing volume. Do not use `docker compose down -v` as a routine retry: it deletes the exercise's database volume.

If requests slow down under load while the container stays healthy, inspect pool usage, query duration, and database locks. A health check can succeed while every application connection is occupied. Raising the startup timeout will not free a connection, and a bigger pool can increase the work competing for database resources.

**Key points**
- Use `org.springframework.boot.ignore: "true"` to exclude discovery without excluding startup.
- Inspect the merged Compose configuration before debugging what Boot sees.
- Healthy, reachable, authenticated, and able to serve requests are distinct states.
- Editing initialization credentials does not update an existing PostgreSQL volume.

## What Spring Boot Docker Compose Support Is NOT

```mermaid
flowchart TD
    Q["What needs an owner"] -->|Container startup order| C["Compose"]
    Q -->|Disposable test database| T["Test harness"]
    Q -->|Deployed database| P["Platform or database team"]
```

1. **What needs an owner** separates local application startup from other jobs that have their own lifecycles.
2. **Compose** owns container startup order for services declared in its project, not the startup order of a Java process launched from an IDE.
3. A **Test harness** owns provisioning and cleanup when a test requires a disposable database with known state.
4. The **Platform or database team** owns the deployed database, including availability, credentials, and storage.

### Not a Way to Put the Host App on the Compose Network

Compose normally creates a project network on which containers resolve each other by service name. A container in this project can connect to `postgres:5432` without a published port. The IDE-launched app uses the published port instead. Inside a container, `localhost` refers to that container, not the whole project.

`depends_on` with `condition: service_healthy` tells Compose to wait for the dependency's Docker health check before starting a dependent container. For example, if you later add an `orders` container, the relevant service fragment is:

```yaml
depends_on:
  postgres:
    condition: service_healthy # Orders is a Compose container in this variant.
```

That condition does not apply to a host process, and it does not restart a dependent app when the database becomes unhealthy. A service-level restart policy such as `restart: on-failure` tells Docker what to do when that container exits unsuccessfully. A failing health check alone does not mean the container exited. Neither setting replaces the application's handling of a broken JDBC connection.

### Not Test Isolation by Default

Boot skips Compose support in tests by default. If you deliberately test a Compose-defined topology, keep the Compose module on the test classpath and set `spring.docker.compose.skip.in-tests=false`. In Gradle, that means using `testAndDevelopmentOnly` rather than just `developmentOnly` for this dependency. Manage full-stack setup and cleanup in the test runner when it needs a lifetime wider than one Spring application context.

The following shell wrapper is for Maven integration tests that start a full Boot context. Each parallel job or independently isolated test invocation runs its own wrapper. The example assumes a CI environment with a Docker daemon and only the base `compose.yaml` in use.

```bash
set -eu
project_uuid=$(uuidgen)
project_uuid=$(printf '%s' "$project_uuid" | tr '[:upper:]' '[:lower:]')
export COMPOSE_PROJECT_NAME="orders-it-${project_uuid:?uuidgen returned no ID}"
export SPRING_DOCKER_COMPOSE_SKIP_IN_TESTS=false
export SPRING_DOCKER_COMPOSE_LIFECYCLE_MANAGEMENT=none
trap 'docker compose down -v' EXIT
docker compose up -d --wait
mvn verify
```

The unique project name scopes the containers, network, and non-external named volume. The dynamic host port avoids a collision with another run. Do not introduce a fixed `container_name`, fixed host port, or shared bind mount to the database directory. `none` lets the runner own teardown after all tests finish. If you run tests in parallel *inside* that invocation, they still share its database; isolate their schemas or data, or give each worker its own project. An exit trap is not guaranteed after a forced kill, so prefer disposable runners or arrange stale-project cleanup.

Testcontainers is often simpler when a test needs one real PostgreSQL instance. The test harness creates the container from code and controls its scope. In Boot tests, `@ServiceConnection` can supply its endpoint to auto-configuration. The container still does not reset rows between test methods by itself. Choose Compose for a shared multi-service topology you want to exercise as a unit; choose Testcontainers when the test should declare and own only the dependencies it needs.

### Not a Production Supervisor

*Dev services* is a broader name for infrastructure provisioned for development and sometimes tests. This Boot integration is file-driven: it uses the project you declare and does not decide to start PostgreSQL merely because JDBC is on the classpath. A hand-run `docker compose up -d` is useful when you want explicit ownership; use discovery-only mode if you still want Boot to supply the settings.

For CI, choose one owner. If tests provision with Testcontainers, the test harness owns the database. If a job provides a PostgreSQL service externally, that job owns the database and supplies its endpoint; disable Boot's Compose integration explicitly. In production, the platform owns the database. Boot does not monitor it continuously or update an existing pool's URL if someone recreates the container with a different published port.

**Key points**
- `depends_on` orders Compose containers; it does not order a host JVM.
- Compose tests need explicit opt-in, per-run isolation, and an owner for cleanup.
- Testcontainers fits test-owned dependencies; Compose fits a declared shared topology.
- An external database does not require a Docker CLI on the application host.

## Putting It All Together

For the opening workflow, use the base Compose file, start the app from your IDE, and verify it with one query. For a shared stack, start it yourself and set lifecycle management to `none`. For a run against a database provisioned elsewhere, turn Compose support off and supply ordinary JDBC settings. The Java code stays the same.

```mermaid
flowchart LR
    R["Run configuration"] -->|Local project| L["Compose supplies service metadata"]
    R -->|External database| E["Environment supplies JDBC settings"]
    L --> D["Boot configures the DataSource"]
    E --> D
    D --> A["Orders API executes SQL"]
```

1. **Run configuration** selects who supplies the connection inputs before the application starts.
2. For a local project, **Compose supplies service metadata** and Boot turns it into JDBC connection details.
3. For an external database, the **Environment supplies JDBC settings** and the integration is disabled. There is no Docker discovery step.
4. In either case, **Boot configures the DataSource** from the selected inputs. The **Orders API executes SQL** through the same injected `JdbcClient`.

Save the external configuration as `src/main/resources/application-external-db.yml`. A Spring profile selects an additional set of settings for a particular run. Supply the three environment variables before activating this profile; the database must already be reachable.

```yaml
spring:
  docker:
    compose:
      enabled: false # The CI job or deployment owns the database.
  datasource:
    url: ${ORDERS_JDBC_URL}
    username: ${ORDERS_DB_USER}
    password: ${ORDERS_DB_PASSWORD}
```

```bash
mvn spring-boot:run -Dspring-boot.run.profiles=external-db
```

If CI will supply the connection through Testcontainers rather than through this profile, it can disable only Compose with `SPRING_DOCKER_COMPOSE_ENABLED=false`. Unlike `skip.in-tests`, that switch also works for an ordinary app launch in CI. Neither switch provides a database by itself.

When a connection fails, ask three questions in order: who started the database, which address did the application get, and can it execute SQL with those credentials? Compare the actual published port with the datasource URL before changing configuration. Then run a query. That separates lifecycle, discovery, and database problems without changing three variables at once.

**Key points**
- Choose the lifecycle owner and the source of connection settings for each run.
- Disable Compose in CI when Testcontainers or an external service supplies the database and Compose discovery is not needed. Use `none` when the runner owns a Compose project that Boot should still discover.
- Verify with real SQL rather than treating container health as application success.
