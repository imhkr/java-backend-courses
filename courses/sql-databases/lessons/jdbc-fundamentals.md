# JDBC Fundamentals

A support tool moves 2,500 cents from wallet 101 to wallet 202. It subtracts the money from wallet 101, then tries to add it to wallet 202. The second write fails because wallet 202 does not exist in that environment.

The tool reports that the transfer failed. The operator tries again. Now wallet 101 is down 5,000 cents. The first write took effect both times, even though neither transfer succeeded.

The problem is not the arithmetic. The Java code asked the database to make each update permanent on its own. By the time the second update failed, there was nothing left to undo on the first one.

The fix is to run both updates on one database connection and in one transaction: a unit of work whose changes are either committed together or discarded together. To get that right, you need to know which parts of the work Java owns and which parts the database owns.

**JDBC is the Java standard API for obtaining database connections, binding values to SQL, reading results, and controlling transactions through a database-specific driver.**

## Start With the Connection

A JDBC driver is the library that implements the Java interfaces and speaks the database's network protocol. This lesson uses pgJDBC, the PostgreSQL driver. Your repository, the class that owns the wallet SQL, works with JDBC interfaces; pgJDBC supplies the objects that implement them.

A `DataSource` supplies connections. A `Connection` gives you access to a database session, which is the server-side context that holds state such as the current transaction. A `PreparedStatement` pairs a SQL command with places to bind values. A `ResultSet` is the object you advance through to read rows returned by a command. A write that does not return rows can instead give you an update count: the number of rows affected.

```mermaid
flowchart TD
    REPO["WalletRepository"] --> SOURCE["DataSource"]
    SOURCE --> CONN["Connection"]
    CONN --> STMT["PreparedStatement"]
    STMT --> ROWS["ResultSet from executeQuery()"]
    STMT --> COUNT["Update count from executeUpdate()"]
```
1. `WalletRepository` asks the `DataSource` for a connection. It does not need to know how PostgreSQL credentials are configured or how a network connection is opened.
2. The `DataSource` hands back a `Connection`. That connection determines which database session runs the work.
3. The `Connection` creates a `PreparedStatement` for the repository's SQL. The repository binds values before executing it.
4. The lab's `SELECT` uses `executeQuery()` and returns a `ResultSet`. The repository copies its column values while the resources are open.
5. The lab's `UPDATE` statements do not use `RETURNING`. They use `executeUpdate()`, and the repository checks whether each update affected exactly one row.

JDBC belongs to Java SE. Its core types are in `java.sql`, and `DataSource` is in `javax.sql`. That package is not a Jakarta EE API; `javax.sql.DataSource` is the correct import on Java 25.

For the lab, save the schema and starting data in `db/wallet.sql`. A primary key identifies each wallet. The unique email lets the example look up at most one row, and the balance constraint gives the database a last line of defense against negative balances. Storing cents as integers keeps the transfer arithmetic exact.

```sql
CREATE TABLE wallet (
    id bigint PRIMARY KEY,
    owner_email text NOT NULL UNIQUE,
    balance_cents bigint NOT NULL CHECK (balance_cents >= 0)
);

INSERT INTO wallet (id, owner_email, balance_cents)
VALUES (101, 'sana@example.test', 10000),
       (202, 'dev@example.test', 1000);
```

The database constraint can reject a negative balance, but it cannot infer that two separately committed updates were meant to be a transfer. The repository has to declare that boundary. Conversely, the repository should not be the only place that knows a balance must be nonnegative: another application or a maintenance script might write to the same table.

**Key points**
- A `DataSource` supplies connections; a `Connection` defines the session used for the work.
- A `PreparedStatement` binds values and exposes either rows or an update count.
- A constraint protects a data rule; a transaction groups changes into one outcome.

## Read and Write With JDBC

The read takes an email and returns either a wallet or no match. The transfer takes two IDs and an amount. It returns `true` only after a successful commit and `false` only after a successful rollback of a rejected transfer. A database failure is an exception, not another spelling of `false`.

Put the Java files in `src/main/java/com/example/wallet`. The value returned by the read is a record, a Java type that holds the three values we copy out of the result.

```java
package com.example.wallet;

public record Wallet(long id, String ownerEmail, long balanceCents) {
}
```

The repository receives its `DataSource` through its constructor. Each method gets its own connection and uses Java's try-with-resources construct, which closes the declared resources when the block exits, including on an early return or an exception.

```java
package com.example.wallet;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.Optional;
import javax.sql.DataSource;

public final class WalletRepository {

    private static final int QUERY_TIMEOUT_SECONDS = 2;

    private static final String FIND_BY_EMAIL = """
            SELECT id, owner_email, balance_cents
            FROM wallet
            WHERE owner_email = ?
            """;

    private static final String DEBIT = """
            UPDATE wallet
            SET balance_cents = balance_cents - ?
            WHERE id = ? AND balance_cents >= ?
            """;

    private static final String CREDIT = """
            UPDATE wallet
            SET balance_cents = balance_cents + ?
            WHERE id = ?
            """;

    private final DataSource dataSource;

    public WalletRepository(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public Optional<Wallet> findByEmail(String email) throws SQLException {
        try (Connection connection = dataSource.getConnection();
                PreparedStatement statement = connection.prepareStatement(FIND_BY_EMAIL)) {
            statement.setString(1, email); // Bind a value rather than building SQL text.
            statement.setQueryTimeout(QUERY_TIMEOUT_SECONDS);

            try (ResultSet rows = statement.executeQuery()) {
                if (!rows.next()) {
                    return Optional.empty();
                }

                return Optional.of(new Wallet(
                        rows.getLong("id"),
                        rows.getString("owner_email"),
                        rows.getLong("balance_cents")));
            }
        }
    }

    public boolean transfer(long fromId, long toId, long cents) throws SQLException {
        if (cents <= 0 || fromId == toId) {
            throw new IllegalArgumentException("Use a positive amount and distinct wallets");
        }

        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false); // Keep the two updates in one transaction.

            try {
                if (debit(connection, fromId, cents) && credit(connection, toId, cents)) {
                    connection.commit();
                    return true;
                }
            } catch (SQLException | RuntimeException | Error failure) {
                try {
                    connection.rollback();
                } catch (SQLException rollbackFailure) {
                    failure.addSuppressed(rollbackFailure);
                }
                throw failure;
            }

            connection.rollback();
            return false;
        }
    }

    static boolean debit(Connection connection, long walletId, long cents) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement(DEBIT)) {
            statement.setLong(1, cents);
            statement.setLong(2, walletId);
            statement.setLong(3, cents);
            statement.setQueryTimeout(QUERY_TIMEOUT_SECONDS);
            return statement.executeUpdate() == 1;
        }
    }

    static boolean credit(Connection connection, long walletId, long cents) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement(CREDIT)) {
            statement.setLong(1, cents);
            statement.setLong(2, walletId);
            statement.setQueryTimeout(QUERY_TIMEOUT_SECONDS);
            return statement.executeUpdate() == 1;
        }
    }
}
```

Bind positions start at `1` and correspond to the order of the `?` placeholders. In the debit, the same amount appears twice: once to calculate the new balance and once to test whether the wallet has enough money. The `WHERE` condition is part of the update itself. A separate balance read would not reserve the money for a later write.

A `ResultSet` starts before the first row. Call `next()` before any column getter; `false` means it did not advance to a row. The getters in `findByEmail` use column labels so the Java mapping does not depend on the order of the selected columns. It returns a `Wallet`, not a `ResultSet`: the caller receives values it can use after the database resources are closed.

New connections start in auto-commit mode by default. In this mode, each statement runs in its own transaction rather than waiting for the application to commit a group of statements. Turning auto-commit off lets the repository decide when that group succeeds. Passing the same `Connection` into `debit` and `credit` is what makes the decision apply to both updates.

```mermaid
flowchart TD
    OPEN["Open connection"] --> MANUAL["Disable auto-commit"]
    MANUAL --> DEBIT{"Debit one row?"}
    DEBIT -->|Yes| CREDIT{"Credit one row?"}
    DEBIT -->|No| ROLLBACK["Roll back"]
    CREDIT -->|Yes| COMMIT["Commit"]
    CREDIT -->|No| ROLLBACK
    COMMIT --> CLOSE["Close connection"]
    ROLLBACK --> CLOSE
```
1. `Open connection` obtains the one session the transfer owns. `Disable auto-commit` tells the driver not to finish a transaction automatically after each statement.
2. `Debit one row?` attempts the conditional update. On `Yes`, the repository goes to `Credit one row?`; on `No`, it goes to `Roll back` without attempting a credit.
3. `Credit one row?` adds the amount to the destination. On `Yes`, the repository goes to `Commit`; on `No`, it goes to `Roll back` to undo the debit.
4. `Commit` makes both changes permanent. `Roll back` discards any pending change. Either path proceeds to `Close connection` before the method returns.

The diagram shows the paths where the SQL executes and returns counts. If a statement or the commit throws, the repository attempts a rollback and rethrows the original failure. If that cleanup also throws, the original exception carries the rollback failure as a suppressed exception rather than losing the error that caused cleanup in the first place.

**Key points**
- Bind values by position and call `next()` before reading a result row.
- Keep all statements in one transaction on the same connection.
- Check update counts; no matching row is not a successful transfer.
- Commit or roll back explicitly before closing a connection with auto-commit disabled.

## Under the Hood

At startup, the example constructs a `PGSimpleDataSource` and a `WalletRepository`. The data source holds connection settings. The repository holds that data source and its SQL strings. Neither object opens a database session merely by being constructed.

When `findByEmail` calls `getConnection()`, `PGSimpleDataSource` uses the implementation inherited from `org.postgresql.ds.common.BaseDataSource`, which calls `java.sql.DriverManager.getConnection(...)`. `DriverManager` uses `org.postgresql.Driver` for the PostgreSQL JDBC URL. Opening an `org.postgresql.jdbc.PgConnection` involves opening a socket and authenticating with the server. Unlike a connection pool, which keeps physical connections for reuse, this data source opens a new one each time.

The Java thread that calls the repository waits for the connection and for the ordinary query response. PostgreSQL handles that session in a server process assigned to the connection. Preparing an object in Java is not the same event as parsing a statement in that server process.

```mermaid
sequenceDiagram
    participant Repo as WalletRepository
    participant Conn as PgConnection
    participant Stmt as PgPreparedStatement
    participant Exec as QueryExecutorImpl
    participant DB as PostgreSQL
    Repo->>Conn: prepareStatement
    Conn-->>Repo: Return statement
    Repo->>Stmt: setString
    Repo->>Stmt: executeQuery
    Stmt->>Exec: Execute with bound value
    Exec->>DB: Parse Bind Execute Sync
    DB-->>Exec: Rows and completion
    Exec-->>Stmt: Deliver results
    Stmt-->>Repo: Return PgResultSet
    Repo->>Conn: Close connection
    Conn->>DB: Terminate session
```
1. `WalletRepository` calls `prepareStatement` on `PgConnection` with the SQL string. The driver handles the JDBC `?` placeholder so PostgreSQL can receive its own parameter syntax, `$1`.
2. `PgConnection` returns a `PgPreparedStatement`. It holds the query and parameter storage. This call does not need to run the `SELECT` on PostgreSQL.
3. `WalletRepository` calls `setString` on `PgPreparedStatement`. The driver stores the email in the first parameter slot, separate from the SQL text.
4. `WalletRepository` calls `executeQuery` on `PgPreparedStatement`. This is where the caller asks for the query to run and waits for a result or a failure.
5. `PgPreparedStatement` uses the driver's `QueryExecutorImpl` to send the query and its bound value over the existing connection.
6. On a first execution in pgJDBC's default extended query mode, `QueryExecutorImpl` sends PostgreSQL messages that include `Parse`, `Bind`, `Execute`, and `Sync` in that order. `Parse` supplies the SQL, `Bind` supplies the value for this execution, `Execute` requests the result, and `Sync` marks the end of the message group. These are not four separate round trips; the driver can send messages together.
7. `PostgreSQL` runs the statement and returns row data, if any, followed by completion information. An empty result still has a completion response.
8. `QueryExecutorImpl` decodes the protocol response and passes the results to the driver's statement-side result handling. With the default fetch settings used here, the driver collects the rows in memory as tuples, its internal representations of returned rows.
9. `PgPreparedStatement` returns a `PgResultSet` to `WalletRepository`. The repository advances it with `next()` and copies the three column values into a `Wallet`. In this example, `next()` advances over rows already in memory; it does not send another request for each row.
10. `WalletRepository` closes the `PgResultSet` and `PgPreparedStatement` first, then closes `PgConnection`. The nested resource declarations enforce that order.
11. `PgConnection` closes the physical connection, ending the `PostgreSQL` session. This is the behavior of the unpooled example, not what you should infer from every call to `Connection.close()`.

A `PreparedStatement` gives you value binding regardless of whether PostgreSQL can reuse a prepared statement later. A first execution can use an unnamed statement on the server. Closing the physical connection discards that session, so the next call through this data source cannot reuse its server-side state.

For the transfer, the difference starts at `setAutoCommit(false)`. With pgJDBC, disabling auto-commit sets the connection mode; the driver starts the explicit transaction as needed when executing SQL. The debit and credit then run in the same open transaction. A successful debit can hold a row lock, which prevents competing writers from changing that row, until `commit()` or `rollback()` finishes the transaction. Closing a statement does not release that lock.

### See It Yourself

With the lab wired up, put a breakpoint in `org.postgresql.jdbc.PgPreparedStatement.executeQuery` and step into the execution path. The connection already exists at that point. To see the transaction on the server, pause on the `credit` call after `debit` has returned `true`. In a separate `psql` session using the same database role, run:

```sql
SELECT pid, application_name, state, wait_event_type, wait_event
FROM pg_stat_activity
WHERE application_name = 'wallet-jdbc';
```

The application's URL sets the name in that filter. While Java is paused between the two statements, the session can show `idle in transaction`: PostgreSQL is waiting for another command, but the previous update is still uncommitted. Resume execution promptly so the debugger does not keep the row locked.

**Key points**
- Constructing this data source does not open a connection; calling `getConnection()` does.
- `prepareStatement()` and `executeQuery()` do different work: one creates a JDBC object, the other sends the query.
- With default fetch settings, `next()` walks buffered rows in this example.
- A transaction can hold locks while the Java thread is doing no database work.

## How JDBC Code Fails Under Load

Two bugs often survive tests that use ordinary emails and always seed the destination wallet. First, concatenating an email into the SQL lets input change the command instead of remaining a value. That is SQL injection. Second, reusing a connection without disabling auto-commit leaves the two writes in separate transactions. Reusing the connection is necessary here, but it is not sufficient.

```java
package com.example.wallet;

import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import javax.sql.DataSource;

public final class BrokenWalletExamples {

    private final DataSource dataSource;

    public BrokenWalletExamples(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public boolean walletExistsByEmail(String email) throws SQLException {
        String sql = "SELECT id FROM wallet WHERE owner_email = '" + email + "'"; // Input becomes SQL text.
        try (Connection connection = dataSource.getConnection();
                Statement statement = connection.createStatement();
                ResultSet rows = statement.executeQuery(sql)) {
            return rows.next();
        }
    }

    public boolean transferInAutoCommit(long fromId, long toId, long cents) throws SQLException {
        try (Connection connection = dataSource.getConnection()) {
            // Auto-commit stays on, so a successful debit commits before the credit.
            return WalletRepository.debit(connection, fromId, cents)
                    && WalletRepository.credit(connection, toId, cents);
        }
    }
}
```

Do not wire this class into the application. Compare `walletExistsByEmail` with `findByEmail`, where the SQL never includes the email text. Compare `transferInAutoCommit` with `transfer`: if wallet 999 does not exist, the broken method can return `false` after making the debit permanent. The correct method rolls back before returning `false`.

Now consider two requests spending from wallet 101 at the same time. Each wants to move 7,500 of the original 10,000 cents. PostgreSQL's default `READ COMMITTED` isolation, which controls which committed data each statement can see, lets the second update wait for the first writer and then check the updated row against its own `WHERE` condition.

```mermaid
sequenceDiagram
    participant A as Transfer A
    participant DB as PostgreSQL
    participant B as Transfer B
    A->>DB: Debit 7500 from 101
    DB-->>A: Updated one row
    B->>DB: Debit 7500 from 101
    A->>DB: Credit 202 and commit
    DB-->>B: Updated zero rows
    B->>DB: Roll back
```
1. `Transfer A` asks `PostgreSQL` to debit 7,500 cents from wallet 101.
2. `PostgreSQL` reports that one row was updated. `Transfer A` now has a pending debit and holds the row lock.
3. `Transfer B` asks `PostgreSQL` to debit the same amount from the same wallet. B waits because A has not finished its transaction.
4. `Transfer A` credits wallet 202 and commits. Wallet 101 now has 2,500 cents, and its row lock is released.
5. `PostgreSQL` rechecks the condition for `Transfer B` against the updated wallet. There is not enough money, so it reports zero rows updated.
6. `Transfer B` rolls back and never starts a credit. The repository reports a rejection, not a database failure.

Waiting has a cost even when the result is correct. A contested wallet can leave many Java callers blocked, each with a database connection. Transfers in opposite directions can also deadlock: each transaction holds a row the other needs. Keep the transaction short. Do not wait for an HTTP call or for user input between the debit and credit.

The lab uses three different deadlines. The driver gets three seconds for a socket connection attempt. `setQueryTimeout(2)` sets a two-second statement timeout in JDBC; when it expires, pgJDBC attempts to cancel the running statement. A five-second socket read timeout guards against an unresponsive connection and can close it. These settings measure different waits. None is a two-second deadline for an entire transfer.

To see statement cancellation in the lab, hold a row lock in `psql` and run the application from a second terminal. This `SELECT` does not change the balance; `FOR UPDATE` holds a lock that the application needs for its debit.

```sql
BEGIN;
SELECT id FROM wallet WHERE id = 101 FOR UPDATE;
```

Keep the first session open while the application runs. If PostgreSQL receives the cancellation while the debit is waiting, it returns SQLSTATE `57014`, which means the query was canceled. SQLSTATE is the standard error-code field available through `SQLException.getSQLState()`. Release the lab lock afterward:

```sql
ROLLBACK;
```

Before retrying, distinguish a rejected statement from a lost response. If the network fails while the client waits for `commit()`, the server may already have committed. The repository's rollback attempt is cleanup, not proof that the credit did not happen. Retrying a money movement safely requires a stable operation identifier and a durable way to check whether that operation was already applied. This lab does not implement either.

**Key points**
- Binding values prevents input from changing the command; auto-commit is a separate concern.
- A conditional update can protect correctness even while competing requests wait.
- Connect, query, and socket read timeouts cover different waits.
- A failed commit call is not sufficient evidence that a transfer did not happen.

## What JDBC Is NOT

JDBC gives Java a common set of interfaces. It does not require you to adopt a particular object mapping library, connection lifetime, or SQL dialect.

```mermaid
flowchart TD
    APP["Wallet application"] -->|calls| JDBC["JDBC interfaces"]
    ORM["Optional ORM"] -->|can call| JDBC
    POOL["Optional pool"] -->|exposes| DS["DataSource"]
    DS -->|belongs to| JDBC
    JDBC -->|implemented by| DRIVER["PostgreSQL JDBC driver"]
    DRIVER -->|sends SQL to| DB["PostgreSQL"]
```
1. The `Wallet application` calls `JDBC interfaces` from its repository. It owns the SQL and the transaction boundary.
2. An `Optional ORM` can call the same `JDBC interfaces` for you. An ORM, or object-relational mapper, maps between Java objects and relational data.
3. An `Optional pool` can expose a `DataSource` that lends existing connections rather than opening one on demand for every caller.
4. `DataSource` belongs to the `JDBC interfaces`. The repository can accept a pooled or unpooled implementation without changing its constructor.
5. The `PostgreSQL JDBC driver` supplies the concrete implementations used in the lab and sends the SQL to `PostgreSQL`. The server interprets the SQL and runs it.

### Not an Object Mapper

JDBC does not decide that `owner_email` belongs in `Wallet.ownerEmail()`. The repository does that in the `new Wallet(...)` call. Explicit mapping is useful here because you can see every field and every SQL statement. If most of your code repeats routine mapping and persists large graphs of related objects, writing it all directly in JDBC can cost more than it saves.

### Not a Connection Pool

The `DataSource` interface does not promise reuse, a cap on open sessions, or a queue for waiting callers. With the unpooled implementation, frequent calls pay to open and authenticate new connections. A pool can reuse those connections and limit how many the application opens, but callers can still wait for a connection or contend for the same database row. Pooling does not fix a long transaction.

### Not a SQL Dialect

JDBC standardizes calls such as `setLong` and `executeUpdate`. A driver can translate JDBC escape syntax and parameter markers, but JDBC does not provide general translation between database SQL dialects. Changing drivers is not enough to port code that relies on database-specific types, syntax, or locking behavior. Test the SQL and its concurrency assumptions on the engine you deploy.

**Key points**
- JDBC leaves SQL and row mapping in your hands.
- `DataSource` is a contract, not a guarantee of pooling.
- Portable Java interfaces do not make database behavior portable.

## Putting It All Together

Run the example as a Spring Boot command-line application, with no web server. Boot reads the settings and constructs the components. The repository still uses plain JDBC. The app does not add a pool or a framework-managed transaction, so you can see the exact boundary set by `Connection`.

Use this `pom.xml`. The Spring Boot parent manages the PostgreSQL driver version; the application includes the driver directly.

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
    <artifactId>wallet-jdbc</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter</artifactId>
        </dependency>
        <dependency>
            <groupId>org.postgresql</groupId>
            <artifactId>postgresql</artifactId>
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

Save the connection settings in `src/main/resources/application.yml`. The password comes from the environment rather than the file.

```yaml
wallet:
  jdbc:
    url: 'jdbc:postgresql://localhost:5432/wallet_course?ApplicationName=wallet-jdbc'
    user: wallet_app
    password: "${WALLET_DB_PASSWORD}"
    connect-timeout-seconds: 3
    socket-timeout-seconds: 5
```

The `ApplicationRunner` is a Boot callback that runs after the application context starts. It prints the starting balances, exercises the commit and rollback paths, then reads the balances again. It does not run `BrokenWalletExamples`.

```java
package com.example.wallet;

import java.sql.SQLException;
import javax.sql.DataSource;
import org.postgresql.ds.PGSimpleDataSource;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class WalletApplication {

    public static void main(String[] args) {
        SpringApplication.run(WalletApplication.class, args);
    }

    @Bean
    DataSource walletDataSource(
            @Value("${wallet.jdbc.url}") String url,
            @Value("${wallet.jdbc.user}") String user,
            @Value("${wallet.jdbc.password}") String password,
            @Value("${wallet.jdbc.connect-timeout-seconds}") int connectTimeoutSeconds,
            @Value("${wallet.jdbc.socket-timeout-seconds}") int socketTimeoutSeconds) {
        PGSimpleDataSource source = new PGSimpleDataSource();
        source.setURL(url);
        source.setUser(user);
        source.setPassword(password);
        source.setConnectTimeout(connectTimeoutSeconds);
        source.setSocketTimeout(socketTimeoutSeconds);
        return source;
    }

    @Bean
    WalletRepository walletRepository(DataSource dataSource) {
        return new WalletRepository(dataSource);
    }

    @Bean
    ApplicationRunner walletDemo(WalletRepository wallets) {
        return args -> {
            printBalances("Before", wallets);
            System.out.println("Transfer to 202: " + wallets.transfer(101, 202, 2_500));
            System.out.println("Transfer to 999: " + wallets.transfer(101, 999, 500));
            printBalances("After", wallets);
        };
    }

    private static void printBalances(String label, WalletRepository wallets) throws SQLException {
        Wallet sender = wallets.findByEmail("sana@example.test").orElseThrow();
        Wallet recipient = wallets.findByEmail("dev@example.test").orElseThrow();
        System.out.printf("%s: wallet 101 = %d, wallet 202 = %d%n",
                label, sender.balanceCents(), recipient.balanceCents());
    }
}
```

Use a local PostgreSQL database named `wallet_course` owned by a login role named `wallet_app`. With Java 25 and Maven 3.9 or newer, run these commands from the project directory in Bash. Load the seed file once into the empty database.

```bash
read -r -s -p 'Wallet database password: ' WALLET_DB_PASSWORD
printf '\n'
export WALLET_DB_PASSWORD

psql -h localhost -U wallet_app -d wallet_course -v ON_ERROR_STOP=1 -f db/wallet.sql
mvn spring-boot:run
```

```mermaid
flowchart TD
    SEED["Seed wallets"] --> BEFORE["Read initial balances"]
    BEFORE --> MOVE["Commit move to 202"]
    MOVE --> MISSING["Try move to 999"]
    MISSING --> UNDO["Roll back debit"]
    UNDO --> AFTER["Read final balances"]
```
1. `Seed wallets` inserts 10,000 cents into wallet 101 and 1,000 cents into wallet 202. It does not create wallet 999.
2. `Read initial balances` looks up both wallets by email. The app prints the seeded amounts.
3. `Commit move to 202` transfers 2,500 cents. The app prints `true` because both updates affected one row and the commit succeeded.
4. `Try move to 999` debits 500 cents from wallet 101 within a new transaction, but the credit affects zero rows.
5. `Roll back debit` discards that second debit. The app prints `false` only after the rollback succeeds.
6. `Read final balances` opens new connections and reads 7,500 cents for wallet 101 and 3,500 cents for wallet 202. The effect of the failed transfer is absent.

The verification that matters is the last balance read. A boolean can tell you which branch the repository took. Reading from a new session tells you which changes the database actually kept.

**Key points**
- Wire a `DataSource` into the repository without hiding its JDBC transaction boundary.
- Verify a successful commit and a rollback that follows a successful first write.
- Read persisted state from a new connection instead of trusting a method's return value alone.
