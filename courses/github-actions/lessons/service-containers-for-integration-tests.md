# Service Containers for Integration Tests

The order API’s unit tests pass, but staging rejects the first duplicate order. The unit tests use a mock in place of the repository, so they never run the PostgreSQL statement that is supposed to keep the original order.

You add an integration test: a test that runs several real parts together. It starts Spring, submits the same order ID twice, and checks that PostgreSQL kept the first amount. It passes on your laptop, but the GitHub Actions machine has no database.

Starting PostgreSQL in a shell step gets you closer. The next run still fails: Maven tries to connect while PostgreSQL is setting up its data directory. Starting a process is not the same as being ready to serve a connection.

You declare PostgreSQL as part of the job, give it a readiness check, and pass its address to Maven. The job now waits for the database before running the test, and it fails if Maven finds no integration tests to run.

**A service container is a disposable dependency that GitHub Actions starts for one job, makes reachable from its steps, and removes during job cleanup.**

## Choose the Connection Path

A runner is the machine that executes a job. A **host job** runs its shell steps directly on that machine. A **container job** runs its shell steps inside the container declared with `jobs.<job_id>.container`. Docker container actions run in their own containers, not in the shell step’s execution environment. PostgreSQL has its own container either way. Where the Maven shell step runs determines which database address it uses.

```mermaid
flowchart LR
    Host["Maven on the runner host"] --> Port["Published host port"]
    Port --> Database["PostgreSQL port 5432"]
    Job["Maven in the job container"] --> Alias["Network alias postgres"]
    Alias --> Database
```

1. **Maven on the runner host** connects to the **Published host port** at `127.0.0.1`. Publishing a port makes a port inside the service container reachable through a port on the runner.
2. **Published host port** forwards the connection to **PostgreSQL port 5432**. The host port need not be `5432`.
3. **Maven in the job container** connects through **Network alias postgres**, a hostname Docker resolves on the job’s network. Inside the job container, `127.0.0.1` would point back to the job container itself.
4. **Network alias postgres** leads directly to **PostgreSQL port 5432**. This path does not require a published host port.

Service containers require a Linux runner with Docker. This lesson uses a GitHub-hosted Ubuntu runner and a host job. Its service declares `ports: ["5432"]`, which asks Docker to choose a host port. GitHub Actions exposes the assigned port as `job.services.postgres.ports[5432]`. The `postgres` in that expression is the label used under `services`.

A fixed mapping such as `"5432:5432"` is valid. It is reasonable if a client must use that port and the runner is dedicated to the job. It can fail before Maven starts if a local PostgreSQL process or another job already owns the port. Let Docker choose when no client needs a fixed number.

To run the same test as a container job, add the following at the same level as `services`. Set `JAVA_BUILD_IMAGE` to a compatible image that contains Java 25 and Maven 3.9 or later.

```yaml
container:
  image: "${{ vars.JAVA_BUILD_IMAGE }}"
```

Remove the service’s `ports` and the `setup-java` step. Remove `POSTGRES_PORT` and its diagnostic print, and set `TEST_JDBC_URL` to `jdbc:postgresql://postgres:5432/orders`. Keep the Maven command and report upload. The commands now use the tools in the job image, not those installed on the runner host.

**Key points**
- A host job uses `127.0.0.1` and a published host port.
- A container job uses the service label as its hostname and connects to the container port.
- Dynamic ports avoid host-port collisions; fixed mappings are valid when the port is available.

## Build a Test That Needs PostgreSQL

The order ledger records an order ID once. Its `record` method returns `true` when PostgreSQL inserts a row and `false` when PostgreSQL ignores a duplicate. The test checks both results and reads the stored amount. Checking only the return values would miss a repository that reported a duplicate but overwrote the original amount.

```mermaid
flowchart LR
    Test["OrderLedgerIT"] --> Ledger["OrderLedger"]
    Ledger --> Jdbc["JdbcClient"]
    Jdbc -->|"Insert via JDBC driver"| Db["PostgreSQL server"]
    Db --> Count["Affected row count"]
    Count --> Jdbc
    Jdbc --> Ledger
    Ledger --> Test
    Test -->|"Read stored order"| Jdbc
    Jdbc -->|"Query via JDBC driver"| Db
    Db -->|"Return query results"| Jdbc
    Jdbc -->|"Return stored values"| Test
```

1. **OrderLedgerIT** calls **OrderLedger** twice with the same ID and different amounts.
2. **OrderLedger** gives the insert and its parameters to **JdbcClient**, Spring’s API for executing SQL through JDBC, Java’s database access API.
3. The PostgreSQL JDBC driver sends the insert to the **PostgreSQL server**, which executes it against the `orders` table.
4. The `orders` table has a primary key on `id`, which prevents two rows with the same ID. The **PostgreSQL server** reports an **Affected row count** of one for a new row or zero for an ignored duplicate.
5. The **Affected row count** comes back through **JdbcClient** to **OrderLedger**, which turns it into a boolean and returns it to **OrderLedgerIT**.
6. **OrderLedgerIT** then uses **JdbcClient** to read the row count and stored amount. **JdbcClient** returns those values so the test can assert that the first amount survived.

Use this `pom.xml`. Maven Surefire runs unit tests in the `test` phase. Maven Failsafe runs integration tests in the `integration-test` phase and checks their recorded results in `verify`. `OrderLedgerIT` matches Failsafe’s default `*IT` naming rule.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>order-ledger</artifactId>
    <version>0.0.1-SNAPSHOT</version>

    <properties>
        <java.version>25</java.version>
    </properties>

    <dependencies>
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
            <artifactId>spring-boot-starter-test</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-failsafe-plugin</artifactId>
                <configuration>
                    <!-- Fail if this module discovers no integration tests. -->
                    <failIfNoTests>true</failIfNoTests>
                </configuration>
                <executions>
                    <execution>
                        <goals>
                            <goal>integration-test</goal>
                            <goal>verify</goal>
                        </goals>
                    </execution>
                </executions>
            </plugin>
        </plugins>
    </build>
</project>
```

Without `failIfNoTests`, a naming mistake or an include filter can leave Failsafe with nothing to run and Maven can still return success. A green build with unit tests is not evidence that an integration test ran. Set `failIfNoTests` in modules that are supposed to have integration tests, not across every module in a multi-module build. It is a zero-test guard, not proof that every intended test was selected or that a build with explicit skip flags exercised the database.

Put `OrdersApplication.java` and `OrderLedger.java` under `src/main/java/com/example/orders`. The repository asks PostgreSQL to make the duplicate decision in a single statement rather than checking for a row before inserting it.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(OrdersApplication.class, arguments);
    }
}
```

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class OrderLedger {

    private final JdbcClient jdbc;

    public OrderLedger(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public boolean record(UUID orderId, long totalCents) {
        return jdbc.sql("""
                INSERT INTO orders (id, total_cents)
                VALUES (:id, :total)
                ON CONFLICT (id) DO NOTHING
                """)
                .param("id", orderId)
                .param("total", totalCents)
                .update() == 1; // An ignored duplicate affects zero rows.
    }
}
```

Put the connection settings in `src/test/resources/application.yml`. The JDBC URL is the address the driver uses to reach the database. `TEST_JDBC_URL` has no fallback: a missing address should fail the test, not connect to a database that happens to be running. The login is only for this disposable service.

```yaml
spring:
  datasource:
    url: "${TEST_JDBC_URL}"
    username: orders
    password: orders_test
  sql:
    init:
      mode: always
      schema-locations: classpath:orders-schema.sql
```

Put the table definition in `src/test/resources/orders-schema.sql`. `mode: always` tells Spring Boot to run this script against PostgreSQL rather than limiting basic SQL initialization to embedded databases. If the application already uses versioned schema migrations, run those instead of maintaining a test-only copy of the schema.

```sql
CREATE TABLE IF NOT EXISTS orders (
    id uuid PRIMARY KEY,
    total_cents bigint NOT NULL
);
```

Put `OrderLedgerIT.java` under `src/test/java/com/example/orders`. Each invocation generates its own order ID and reads only that order. The test does not depend on the table starting empty or on another test cleaning up.

```java
package com.example.orders;

import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

@SpringBootTest
class OrderLedgerIT {

    private final OrderLedger ledger;
    private final JdbcClient jdbc;

    @Autowired
    OrderLedgerIT(OrderLedger ledger, JdbcClient jdbc) {
        this.ledger = ledger;
        this.jdbc = jdbc;
    }

    @Test
    void recordsAnOrderOnlyOnce() {
        UUID orderId = UUID.randomUUID();

        assertTrue(ledger.record(orderId, 2_500));
        assertFalse(ledger.record(orderId, 9_900));

        long rowCount = jdbc.sql("SELECT count(*) FROM orders WHERE id = :id")
                .param("id", orderId)
                .query(Long.class)
                .single();
        long storedTotal = jdbc.sql("SELECT total_cents FROM orders WHERE id = :id")
                .param("id", orderId)
                .query(Long.class)
                .single();

        assertEquals(1L, rowCount);
        assertEquals(2_500L, storedTotal);
    }
}
```

**Key points**
- Assert the database’s response and its stored state.
- Use test-specific data so cases can share a database without sharing rows.
- Run `mvn verify` and configure Failsafe to reject zero discovered tests.

## Under the Hood

There are two startups. The runner starts the service and waits for Docker to report it healthy. Docker runs `pg_isready` inside the service container to check whether PostgreSQL accepts connections over TCP. Later, Failsafe starts a Java Virtual Machine (JVM), and Spring uses the published address to log in and apply the schema. The first startup makes the second possible; it does not prove the second will succeed.

```mermaid
sequenceDiagram
    participant Run as Runner
    participant Dock as Docker
    participant Probe as pg_isready
    participant Db as Postgres
    participant Build as Maven
    participant Jvm as Test JVM
    Run->>Dock: Create job network
    Run->>Dock: Pull service image
    Run->>Dock: Create service with environment, port mapping, and health check
    Run->>Dock: Start service
    Dock->>Db: Launch image entrypoint
    par Database startup
        Db->>Db: Initialize data and start the final TCP listener
    and Docker health checks (one probe shown)
        Dock->>Probe: Run pg_isready inside the service container
        Probe->>Db: Check PostgreSQL readiness over TCP
        Probe-->>Dock: Exit with probe status
    and Runner setup and build
        Run->>Dock: Ask for published port
        Dock-->>Run: Return assigned host port
        Run->>Run: Store port in job context
        Run->>Dock: Inspect service health
        Dock-->>Run: Return current health status
        loop While the returned status is starting
            Run->>Dock: Inspect service health again after a delay
            Dock-->>Run: Return current health status
        end
        alt Service is healthy
            Run->>Build: After checkout and Java setup, run verify with TEST_JDBC_URL
            Build->>Jvm: Fork JVM and run OrderLedgerIT
            Note over Db,Jvm: Successful Spring startup shown
            Jvm->>Db: Connect and authenticate over JDBC
            Db-->>Jvm: Confirm successful login
            Jvm->>Db: Apply schema
            Db-->>Jvm: Return schema result
            Jvm->>Db: Run inserts and reads
            Db-->>Jvm: Return counts and values
            Jvm-->>Build: Report test results
            Build->>Build: Write Failsafe reports and check the recorded result in verify
            Build-->>Run: Return build exit status
        else Service is unhealthy
            Run->>Run: Fail container setup and skip normal build steps
        end
    end
```

1. **Runner** asks **Docker** to create the job network and explicitly pulls the service image. Docker can reuse cached layers. The runner then asks Docker to create the container with the declared environment, port mapping, and probe, and to start it.
2. **Docker** launches the **Postgres** image entrypoint, the program the image runs at startup.
3. On a fresh data directory, **Postgres** uses `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB` to initialize the login and database, then starts the final TCP listener.
4. Independently of the runner's polling, **Docker** runs `pg_isready` inside the container. The probe uses TCP so it cannot mistake the temporary server used during initialization, which listens only on a Unix socket, for the final listener.
5. **Runner** asks **Docker** for the published port. **Docker** returns the assigned host port, and **Runner** stores it in the job context, the structured data available to workflow expressions. The port can be assigned before PostgreSQL is ready.
6. **Runner** makes an initial inspection of the health status recorded by **Docker** and repeats the inspection only while that status is `starting`. It proceeds on `healthy`; if it observes `unhealthy`, container initialization fails and the normal build steps do not run.
7. On the success path, after checkout and Java setup, **Runner** expands the port expression and starts **Maven** with the resulting JDBC URL in `TEST_JDBC_URL`.
8. **Maven** reaches `integration-test`. Failsafe forks **Test JVM** to run `OrderLedgerIT`.
9. **Test JVM** starts Spring and applies the schema. **Postgres** returns the schema result; a connection or script error can fail context startup before the test method runs.
10. Once Spring has started, **Test JVM** runs the inserts and reads. **Postgres** returns update counts and query values. `OrderLedger` converts the insert counts to booleans; the test asserts those booleans, the queried row count, and the stored amount.
11. **Test JVM** reports results to **Maven**, where Failsafe writes its reports. In `verify`, Failsafe checks the recorded result. **Maven** returns its exit status to **Runner**, which uses it to mark the step.

At Spring startup, Boot configures a `DataSource`, the interface that supplies database connections. The JDBC starter brings in HikariCP, which maintains a pool of connections so callers can borrow and return them instead of opening a new connection for every statement. Boot configures `JdbcClient` for the repository and uses the data source to run the schema script. Unlike `pg_isready`, that script requires a successful login and permission to create the table.

During the test, the JUnit thread calls `record`. `JdbcClient` takes named parameters such as `:id` through `NamedParameterJdbcTemplate` to `JdbcTemplate`. Spring borrows a connection and binds the values to a JDBC `PreparedStatement`, which keeps the parameters separate from the SQL text. The Java thread waits while PostgreSQL executes the statement on the server process handling that connection. With auto-commit enabled and no enclosing transaction, each successful insert commits independently. `JdbcTemplate` releases the connection back to the pool when the JDBC operation finishes, before `record` returns.

That wait matters under load. If a different transaction has inserted the same ID but has not committed, PostgreSQL’s unique index cannot yet tell whether the row is a lasting conflict. The second insert may wait for the first transaction to finish, holding a Java thread and a pooled connection. With PostgreSQL’s default `READ COMMITTED` isolation, the second insert skips the row if the first commits, or can insert it if the first rolls back and no other writer wins. The sequential test checks the duplicate rule, not performance under contention.

Failsafe separates execution from verification so later lifecycle phases can do cleanup before a test failure fails the build. Here Docker cleanup belongs to the runner, not Maven. Calling `mvn integration-test` stops before the verification phase; it is not an equivalent CI command.

### See It Yourself

With the Compose service from the last section running, inspect Docker’s recorded probe results and open PostgreSQL’s session view:

```bash
container_id="$(docker compose ps -q postgres)"
docker inspect --format '{{json .State.Health}}' "$container_id"

docker compose exec -T postgres psql -U orders -d orders -c \
  "SELECT pid, state, wait_event_type, wait_event
   FROM pg_stat_activity
   WHERE datname = current_database() AND pid <> pg_backend_pid();"
```

Run the query from a second terminal while the test is paused just before `assertFalse`, for example at a debugger breakpoint. The health record shows the probe history; the query shows server sessions for the database. A pool connection can be idle between statements even though the test is still running. For the build result, inspect `target/failsafe-reports/` after `verify`.

**Key points**
- Docker checks server readiness; Spring checks that the client can connect and use the schema.
- The runner passes an assigned port to Maven, and Failsafe runs the test in a JVM.
- A live database can still make a statement wait, consuming a thread and a connection.

## Make the Workflow Fail for the Right Reason

This walkthrough deliberately targets PostgreSQL 18. Use `postgres:18` in both CI and Compose so the two paths test the same database major. A major-version tag can move as patches ship. To reproduce identical image contents, use the same platform and pin the same reviewed digest in both places. A multi-platform index digest by itself does not ensure that both environments select the same platform image.

This fragment shows how a valid port mapping can distract from two actual mistakes:

```yaml
services:
  postgres:
    image: postgres:18
    env:
      POSTGRES_DB: orders
      POSTGRES_USER: orders
      POSTGRES_PASSWORD: orders_test
    ports:
      - "5432:5432" # Valid, but fails if host port 5432 is in use.
    # No health check: starting the container does not prove readiness.
steps:
  - run: mvn test # Stops before Failsafe runs OrderLedgerIT.
```

Put the complete job in `.github/workflows/integration.yml`. An artifact is a file or directory retained with the workflow run after the job ends. This job uploads Failsafe reports even when Maven fails, if the run has not been cancelled.

```yaml
name: Java integration tests

on:
  pull_request:
  push:

permissions:
  contents: read

jobs:
  integration:
    name: Order ledger integration
    runs-on: ubuntu-latest
    timeout-minutes: 15
    services:
      postgres:
        image: postgres:18
        env:
          POSTGRES_DB: orders
          POSTGRES_USER: orders
          POSTGRES_PASSWORD: orders_test
        ports:
          - "5432" # Let Docker assign the host port.
        options: >-
          --health-cmd "pg_isready -h 127.0.0.1 -p 5432 -U orders -d orders"
          --health-start-period 20s
          --health-interval 5s
          --health-timeout 3s
          --health-retries 12
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: "25"
      - name: Verify with PostgreSQL
        env:
          POSTGRES_PORT: "${{ job.services.postgres.ports[5432] }}"
          TEST_JDBC_URL: "jdbc:postgresql://127.0.0.1:${{ job.services.postgres.ports[5432] }}/orders"
        run: |
          printf 'PostgreSQL host port: %s\n' "$POSTGRES_PORT"
          mvn --batch-mode verify
      - name: Upload Failsafe reports
        if: ${{ !cancelled() }} # Retain reports after a failed build.
        uses: actions/upload-artifact@v7
        with:
          name: failsafe-reports
          path: target/failsafe-reports/
          if-no-files-found: warn
```

```mermaid
flowchart TD
    Setup["Initialize PostgreSQL service"] --> Ready{"Pull, startup, and health check pass?"}
    Ready -->|"No: skip normal build steps"| UploadGate{"Job not cancelled?"}
    Ready -->|"Yes"| Tools["Check out code and set up Java"]
    Tools --> ToolsReady{"Checkout and Java setup succeed?"}
    ToolsReady -->|"No: skip Maven"| UploadGate
    ToolsReady -->|"Yes"| Maven["Run Maven verify"]
    Maven -->|"Record Maven step result"| UploadGate
    UploadGate -->|"Yes"| Reports["Attempt to upload Failsafe reports"]
    UploadGate -->|"No"| Finish["Finalize job and report its conclusion"]
    Reports --> Finish
```

1. **Initialize PostgreSQL service** pulls the image, starts the service, and waits for the health check. This happens before the build steps.
2. If initialization fails, the normal build steps are skipped. Look in **Initialize containers** for the pull or startup failure. The upload step may still run, but Maven has not produced any reports.
3. If initialization, checkout, and Java setup succeed, **Run Maven verify** records a step result from Maven’s exit status.
4. **Attempt to upload Failsafe reports** can run after a failed step because its condition is `!cancelled()`. A missing-files warning does not erase a Maven failure; an upload error can fail an otherwise successful job.
5. The required check reflects the final job conclusion, not just Maven’s exit status.

### Make zero tests block a merge

A required check is a job result that repository rules require before merging. In branch protection or a ruleset, require the check reported by `Order ledger integration`. The enforcement chain is `failIfNoTests` → nonzero Maven exit → failed job → blocked merge. Do not put `continue-on-error` on the Maven step or swallow its exit status with `|| true`. Make the job run for the pull requests it is meant to gate.

To verify the guard, temporarily rename the only integration test so it matches neither Failsafe’s patterns nor Surefire’s patterns. With PostgreSQL ready, run the following, then restore the name and run it again:

```bash
mvn --batch-mode clean verify # Clear stale classes before checking discovery.
```

The renamed case must fail because Failsafe has no tests to run. `clean` matters here: otherwise the old `OrderLedgerIT.class` under `target` can still be discovered. The restored case should pass if the database and code work. This is stronger evidence than checking whether a report directory exists.

### Separate startup failure from a database lost mid-suite

If setup fails, start with **Initialize containers** in the job log. A missing image tag produces a registry error before there is any PostgreSQL process log. An unhealthy service has started, but the probe did not clear the gate. The `20s` start period gives initialization a grace period before failed probes count while the service is starting; it does not impose a minimum wait. If a private image needs authentication, use `services.postgres.credentials`. A `docker login` step runs too late for the service pull.

Once Docker reports `healthy`, its probes continue, but the runner does not use later health changes to gate each SQL statement or automatically replace the service. If PostgreSQL disappears halfway through the suite, find the first failing test and its underlying JDBC error. A refused connection or broken socket points you toward the service; an assertion that got `9_900` instead of `2_500` points you toward the code. Preserve the Failsafe reports and compare the time of the first failure with the PostgreSQL service output. When reproducing on a runner you control, inspect Docker’s health history and container exit state. Check for a server crash, a restart, or memory or disk pressure before changing the startup probe.

Let the original run fail. Set finite connection and read deadlines so a broken connection does not consume the job’s entire timeout. With the PostgreSQL JDBC driver, `connectTimeout=5` limits each socket connection attempt to five seconds, and `socketTimeout=30` limits socket reads to 30 seconds. These are not deadlines for acquiring a pooled connection or completing an entire query. Choose values that fit the suite; a short socket timeout can turn a slow but valid query into a failure.

A fresh-job rerun can help confirm a diagnosed infrastructure incident because it starts with a new database. Do not retry assertions, migration errors, or every failed write inside the suite. A dropped connection can leave the client unsure whether the server committed a write. Repeating `record` might return `false` because the first attempt already inserted the row, not because the behavior under test was correct. Automatic retries can also hide overload caused by the suite itself. If recovery is the behavior you want to test, induce the outage deliberately and assert a bounded recovery and the final database state.

**Key points**
- Require the job that runs `verify`, and fail that job when Failsafe discovers zero tests.
- Use setup logs for pull and startup failures, and Failsafe reports for failures after Maven starts.
- A startup probe is not a runtime recovery policy; keep the first failure and investigate before rerunning.

## What Service Containers Are NOT

```mermaid
flowchart LR
    Service["Job service container"] --> Shared["Not a cross-job database"]
    Service --> Owned["Not a test-owned dependency"]
    Service --> Staging["Not a staging environment"]
```

1. **Job service container** belongs to one workflow job and is cleaned up with it.
2. **Not a cross-job database** means another job cannot rely on that container or its rows.
3. **Not a test-owned dependency** means the workflow controls when the database starts and stops, not the Java test.
4. **Not a staging environment** means the service gives you a real database, not the rest of the deployed system.

### A Database Shared Across Jobs

Two jobs with the same service declaration get different containers. `needs` can order jobs and expose declared outputs; it does not keep the earlier service alive. Set up schema and data in each job that uses them. Within a job, do not truncate a shared table while another test might be writing to it. Use unique IDs as this test does, or give cases separate schemas when they need independent state.

### A Replacement for Testcontainers

Testcontainers is a Java library that lets tests start Docker dependencies and discover their addresses. Prefer it when tests should start their own database from an IDE or when different cases need different PostgreSQL settings. Prefer a workflow service when a job needs one shared instance whose startup is visible in the job log. Do not start both for the same tests by default: it adds work and makes it easier to connect to the wrong instance.

### A Production Rehearsal

This test checks real SQL, JDBC parameter binding, and Spring wiring. It does not check managed database failover, production TLS, or pool behavior under representative traffic. Dynamic ports prevent collisions, but jobs on a shared runner still compete for CPU, memory, and disk. Use a separate environment when the question is how the deployed system behaves under load.

**Key points**
- Give the dependency one lifecycle owner.
- Initialize data in the job that needs it and isolate tests within that job.
- A passing integration test is evidence about behavior, not production capacity.

## Putting It All Together

The test does not need to know who started PostgreSQL. In CI the runner supplies the address. Locally, Docker Compose starts the service and the shell supplies the address. Both routes exercise the same Maven configuration and assertions.

```mermaid
flowchart LR
    Ci["GitHub Actions service"] --> Url["TEST_JDBC_URL"]
    Local["Local Compose service"] --> Url
    Url --> Verify["Maven verify"]
    Verify --> Test["OrderLedgerIT"]
```

1. **GitHub Actions service** publishes a port that the workflow puts in **TEST_JDBC_URL**.
2. **Local Compose service** publishes a port that the shell puts in the same **TEST_JDBC_URL**.
3. **TEST_JDBC_URL** supplies the database address to the test process launched by **Maven verify**.
4. **Maven verify** runs **OrderLedgerIT** through Failsafe and verifies the result: the database contains one row for the ID, with the first amount.

Put this in `compose.yaml`. Unlike the workflow’s port declaration, the local mapping explicitly binds to loopback while leaving the host port to Docker. A client connecting to `127.0.0.1` does not by itself restrict who else can reach a published port; the bind address controls that.

```yaml
services:
  postgres:
    image: postgres:18
    environment:
      POSTGRES_DB: orders
      POSTGRES_USER: orders
      POSTGRES_PASSWORD: orders_test
    ports:
      - "127.0.0.1::5432" # Bind to loopback and assign the host port.
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-p", "5432", "-U", "orders", "-d", "orders"]
      start_period: 20s
      interval: 5s
      timeout: 3s
      retries: 12
```

Run this in Bash from the project root with Java 25, Maven 3.9 or later, and Docker Compose. Compose waits for health before the shell reads the assigned address. The exit trap removes the service and its volumes even when Maven fails. Use it only for this disposable project. To inspect a local failure using the commands in **See It Yourself**, keep the service running until you have collected the evidence, then run `docker compose down --volumes`.

```bash
set -eu
trap 'docker compose down --volumes' EXIT

docker compose up -d --wait --wait-timeout 120
postgres_address="$(docker compose port postgres 5432)"
export TEST_JDBC_URL="jdbc:postgresql://${postgres_address}/orders"

mvn --batch-mode verify
```

**Key points**
- Use the same database major, tests, and `mvn verify` command locally and in CI.
- Discover the database address at runtime instead of hard-coding a host port.
- Keep setup, discovery, and test failures distinct so a red check tells you where to look.
