# Exception Translation

The registration API checks whether `ada@example.com` is available. Two requests arrive together. Both checks say yes, but PostgreSQL accepts only one insert: the table has a unique constraint, a database rule that prevents two rows from sharing the same email.

The losing request gets a `SQLException`, the Java Database Connectivity (JDBC) exception for a database operation that failed. The API returns a server error. A developer fixes that by catching every `SQLException` and returning `409 Conflict`. Now an unavailable database also looks like a taken email.

The team moves the database-specific classification into Spring’s data access layer. When PostgreSQL reports a duplicate key, the registration code sees `DuplicateKeyException`. When the connection fails, that failure does not take the duplicate-key branch.

The database still decides which write wins. Spring describes the failure in terms the Java application can use. The registration service makes the last decision: whether this particular duplicate means the email is taken.

**Exception translation converts a database driver or persistence provider’s failure into a Spring data access exception that application code can classify without depending on that vendor’s exception types.**

## Separate the Database Failure from the Business Decision

`DataAccessException` is the base class of Spring’s data access exceptions. It is unchecked, so Java does not require callers to catch it or declare it with `throws`. Subclasses distinguish failures such as a duplicate key, invalid SQL, or an inability to obtain a connection. Most callers can let these exceptions propagate. Catch one when you know what to do differently.

For registration, the important distinction is between a *technical classification* and a *business meaning*. `DuplicateKeyException` is the technical classification. “That email is taken” is the business meaning, and it is correct only if you know which write failed and which uniqueness rule it could have violated.

```mermaid
flowchart TD
    A["Registration insert"] --> B["PostgreSQL"]
    B -->|Insert succeeds| C["Registration created"]
    B -->|Statement fails| D["Spring JDBC"]
    D -->|Duplicate key on this insert| E["Email already taken"]
    D -->|Other data access failure| F["Failure propagates"]
```

1. **Registration insert** asks **PostgreSQL** to create one row. The database checks uniqueness as part of the write, so the application does not have to coordinate two concurrent requests.
2. If PostgreSQL accepts the insert, the service returns **Registration created**.
3. If the statement fails, the JDBC driver throws an exception. **Spring JDBC** classifies it before returning control to the service.
4. A **Duplicate key on this insert** becomes **Email already taken** because the example table has exactly one uniqueness rule.
5. For an **Other data access failure**, the **Failure propagates**. The service does not pretend that it knows the email is taken.

Create the table in a PostgreSQL database before running the example. The email is the primary key, which means PostgreSQL requires it to be present and unique. There is no generated ID or second unique column to confuse the mapping.

```sql
CREATE TABLE registration (
    email text,
    CONSTRAINT registration_email_pk PRIMARY KEY (email)
);
```

If the table later gains another uniqueness rule, revisit the mapping. Spring’s duplicate-key type says what kind of rule failed, not which business promise the rule represents. A second unique column makes a catch that was correct yesterday potentially misleading today.

**Key points**
- Let the database enforce uniqueness; a preliminary lookup cannot settle a race.
- A Spring exception type describes a technical failure, not a business outcome.
- Catch a narrow exception only where you have enough context to act on it.

## Write the Registration Path

Use `org.springframework.boot:spring-boot-starter-jdbc` and `org.postgresql:postgresql` in a Spring Boot project. Configure the PostgreSQL connection in `application.yml`. Put the classes in `com.example.registration`, with the application class in that package so Boot discovers the repository and service. Each public type belongs in a file with the same name as the type.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/course
    username: ${DB_USER}
    password: ${DB_PASSWORD}
```

```java
package com.example.registration;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class RegistrationApplication {

    public static void main(String[] args) {
        SpringApplication.run(RegistrationApplication.class, args);
    }
}
```

`JdbcClient` is Spring’s fluent interface for JDBC operations. Its `param` call binds a value separately from the SQL text. The repository, a class that owns access to this table, issues the insert and does not decide what a duplicate means to the caller.

```java
package com.example.registration;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class RegistrationRepository {

    private final JdbcClient jdbcClient;

    public RegistrationRepository(JdbcClient jdbcClient) {
        this.jdbcClient = jdbcClient;
    }

    public void insert(String email) {
        jdbcClient.sql("insert into registration (email) values (:email)")
                .param("email", email)
                .update();
    }
}
```

The service catches only `DuplicateKeyException`. The `try` block encloses one write, so the service knows exactly which operation failed. The result is an application decision, not an HTTP status or a database exception.

```java
package com.example.registration;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;

@Service
public class RegistrationService {

    public enum Outcome {
        CREATED,
        EMAIL_ALREADY_TAKEN
    }

    private final RegistrationRepository repository;

    public RegistrationService(RegistrationRepository repository) {
        this.repository = repository;
    }

    public Outcome register(String email) {
        try {
            repository.insert(email);
            return Outcome.CREATED;
        } catch (DuplicateKeyException failure) { // This insert has one uniqueness rule.
            return Outcome.EMAIL_ALREADY_TAKEN;
        }
    }
}
```

```mermaid
flowchart LR
    A["RegistrationService"] -->|Pass email| B["RegistrationRepository"]
    B -->|Bind and execute| C["JdbcClient"]
    C -->|Success| D["CREATED"]
    C -->|DuplicateKeyException| E["EMAIL_ALREADY_TAKEN"]
    C -->|Other exception| F["Caller handles failure"]
```

1. **RegistrationService** passes the email to **RegistrationRepository**, which owns the SQL.
2. **RegistrationRepository** asks **JdbcClient** to bind the email and execute the insert.
3. On **Success**, the call returns through the repository, and the service returns **CREATED**.
4. A **DuplicateKeyException** escapes the repository and reaches the service’s catch block, which returns **EMAIL_ALREADY_TAKEN**.
5. An **Other exception** skips that catch block. At **Caller handles failure**, the caller applies its normal error policy instead of treating the failure as a conflict.

Do not broaden the catch just to keep the method from throwing. The following version returns the wrong result if the application’s database role loses `INSERT` permission, if a deployment forgets to create the table, or if the connection cannot be obtained.

```java
package com.example.registration;

import org.springframework.dao.DataAccessException;

public class BroadCatchRegistrationService {

    private final RegistrationRepository repository;

    public BroadCatchRegistrationService(RegistrationRepository repository) {
        this.repository = repository;
    }

    public RegistrationService.Outcome register(String email) {
        try {
            repository.insert(email);
            return RegistrationService.Outcome.CREATED;
        } catch (DataAccessException failure) { // Wrong: every database failure looks like a duplicate.
            return RegistrationService.Outcome.EMAIL_ALREADY_TAKEN;
        }
    }
}
```

The narrow catch in `RegistrationService` is the correction. These examples assume the insert is a standalone operation with JDBC auto-commit, where each successful statement commits on its own. Neither example opens a Spring transaction. If a caller supplies a wider transaction, catching the exception does not make it safe to continue writing; the transaction boundary needs separate attention.

**Key points**
- Put SQL in the repository and interpret the result in the service.
- Keep the catch block close to the operation whose failure you understand.
- With `JdbcClient`, JDBC exception translation does not require `@Repository`.

## Under the Hood

Two paths can produce a Spring data access exception. The first runs inside Spring JDBC when a template executes a statement. The second runs at a repository proxy, an object that wraps a repository and can intercept calls to it. The examples use the first path. Knowing which path you are using tells you where to set a breakpoint and why two persistence technologies may classify the same database failure differently.

### Spring JDBC Translates Where the Statement Runs

At startup, Boot configures a `DataSource`, the JDBC interface for obtaining connections, and the JDBC components that use it. In the conventional Boot configuration, `JdbcClient` uses the configured named-parameter JDBC operations. No insert runs at startup merely because these objects are created. The client and templates can be shared across requests; a bound email and its statement belong to one invocation.

```mermaid
sequenceDiagram
    participant Repo as Repository
    participant Client as JdbcClient
    participant Template as JdbcTemplate
    participant Driver as JDBC driver
    participant Tx as Translator
    Repo->>Client: update with bound email
    Client->>Template: delegate prepared update
    Template->>Driver: executeUpdate
    Driver-->>Template: SQLException with 23505
    Template->>Tx: translate SQL failure
    Tx-->>Template: DuplicateKeyException
    Template-->>Client: throw translated exception
    Client-->>Repo: propagate exception
```

1. **Repository** calls `update` on **JdbcClient** after supplying the email. The bound value is data, not part of the SQL text.
2. **JdbcClient** reaches **JdbcTemplate** through the named-parameter JDBC operations. `NamedParameterJdbcTemplate` parses the named SQL, turns `:email` into a JDBC `?` placeholder, and arranges for the value to be bound to a prepared statement. A prepared statement holds the SQL and accepts parameter values separately.
3. **JdbcTemplate** obtains a connection through `DataSourceUtils`, which can reuse a connection bound to the current thread by a Spring JDBC transaction. The template executes the prepared statement through the **JDBC driver**.
4. The **JDBC driver** sends the operation to PostgreSQL. On a duplicate, it delivers a `SQLException` to **JdbcTemplate** with SQL state `23505`. A SQL state is a five-character code that describes a database error.
5. **JdbcTemplate** closes the statement and releases its use of the connection on this failure path. Releasing a transaction-bound connection does not close the surrounding transaction. The template then calls its **Translator**, an implementation of `SQLExceptionTranslator`, with the operation description, SQL, and exception.
6. **Translator** returns a `DuplicateKeyException` for this failure. The Spring exception retains the JDBC exception as its cause, so operational diagnostics can still reach the original SQL state.
7. **JdbcTemplate** throws the translated exception back through the named-parameter operations to **JdbcClient**.
8. **JdbcClient** lets the exception propagate to **Repository**. The repository does not catch it, so `RegistrationService` gets the exception from that one insert.

The database call and translation are synchronous: the Java thread executing `register` waits for the JDBC call and runs the translation on that same thread. Translation does not start a worker thread or ask PostgreSQL a second time what happened. Templates can be shared because the statement, its bound arguments, and the caught exception are specific to each call.

A standard `JdbcTemplate` normally uses `SQLExceptionSubclassTranslator` unless configured otherwise. It first examines the JDBC exception subclass and can use `SQLStateSQLExceptionTranslator` as a fallback. The SQL-state translator can recognize PostgreSQL’s `23505` as a duplicate key even if the driver exception’s Java type does not by itself identify a duplicate. Spring also offers `SQLErrorCodeSQLExceptionTranslator`, which can classify using database-specific error-code mappings. Do not assume every template consults a vendor-code table for every failure.

`JdbcTemplate` gets its translator through `JdbcAccessor`. The translator can be initialized lazily, so constructing the template and selecting the translator do not have to happen at the same time. Once translation runs, `SQLExceptionTranslator.translate` may return `null` if it cannot classify the failure. `JdbcTemplate` then uses `UncategorizedSQLException` rather than dropping the original exception or guessing at a category.

### Repository Proxies Translate Exceptions That Escape a Method

Direct Jakarta Persistence calls have a different entry point. `EntityManager`, the Jakarta Persistence interface for working with entities, can throw unchecked exceptions from the persistence provider. A plain class that calls it does not get Spring JDBC’s statement-level translation. Spring can instead translate a provider exception as it crosses a managed repository boundary.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Advice as Repo advice
    participant Repo as Repository
    participant Provider as JPA provider
    participant Tx as Translators
    Caller->>Advice: call repository method
    Advice->>Repo: invoke target
    Repo->>Provider: execute persistence work
    Provider-->>Repo: provider exception
    Repo-->>Advice: exception escapes
    Advice->>Tx: classify if eligible
    Tx-->>Advice: match or no match
    Advice-->>Caller: throw resulting exception
```

1. **Caller** invokes the managed repository through its proxy. **Repo advice** is the interceptor code that runs around the method call.
2. **Repo advice** delegates to **Repository**, the target object that contains the persistence code.
3. **Repository** asks the **JPA provider** to execute the persistence work. The provider, such as Hibernate, implements Jakarta Persistence.
4. If the work fails at this point, the **JPA provider** throws a provider exception back into **Repository**.
5. If that exception escapes **Repository** while the interceptor is still on the call stack, **Repo advice** catches it.
6. **Repo advice** asks **Translators** to classify the exception if it is eligible. By default, the interceptor does not translate an exception that the invoked method explicitly declares it can throw.
7. **Translators** return a match or no match. A translator can decline an exception it does not understand, so one translator need not know every provider.
8. **Repo advice** throws the matching Spring exception to **Caller**, or rethrows the original if translation does not apply or no translator matches.

At startup, `PersistenceExceptionTranslationPostProcessor` adds a `PersistenceExceptionTranslationAdvisor` to eligible Spring-managed `@Repository` beans. An advisor pairs a rule for which calls to intercept with the interceptor that handles them. The post-processor can add the advisor to an existing eligible proxy or create a proxy. The annotation marks the class; the registered infrastructure does the work. Spring Data JPA repositories also have exception translation in their repository proxy infrastructure.

At call time, `PersistenceExceptionTranslationInterceptor` invokes the target and catches an escaping `RuntimeException`. It can detect `PersistenceExceptionTranslator` beans from the bean factory and use a `ChainedPersistenceExceptionTranslator` to try them in order. Each translator implements `translateExceptionIfPossible`; the chain uses the first non-null answer. In a Spring-managed JPA setup, the entity manager factory infrastructure can delegate to a `JpaDialect`, Spring’s provider-specific integration interface. `HibernateJpaDialect` is the Hibernate implementation.

Do not assume JPA will produce the same leaf exception as JDBC. A Hibernate uniqueness failure can reach the service as `DataIntegrityViolationException` rather than `DuplicateKeyException`. The former covers more integrity failures than duplicate keys. Broadening the catch to it and continuing to report “email taken” trades a visible failure for a false business result.

### See It Yourself

Run the Boot application with the table created. In a debugger, evaluate `RegistrationService.register("ada@example.com")` twice on a Spring-injected service. Use a fresh email for the first call. Put a breakpoint in `JdbcTemplate.translateException` and step into `SQLExceptionTranslator.translate` on the second call. Inspect `SQLException.getSQLState()` for `23505`, then inspect the exception the template throws. The first call returns `CREATED`; the second returns `EMAIL_ALREADY_TAKEN`.

For the proxy path in a JPA application, break in `PersistenceExceptionTranslationInterceptor.invoke`. Step through a failing call on an injected repository. Compare that with a failure raised during commit after the repository method has returned: the repository interceptor is no longer on the stack. That difference explains why the same database constraint can surface at a different Java call site.

**Key points**
- Spring JDBC translates statement failures inside the template; a repository proxy is not needed.
- Repository advice can translate only exceptions that escape while it is on the stack.
- JDBC and JPA need not produce the same exception subclass for the same constraint.
- Inspect the cause and SQL state to see what the driver actually reported.

## Handle Failure at the Right Boundary

A transaction groups database operations so they commit together or roll back together. A flush sends pending persistence changes to the database without committing the transaction. JPA can defer an insert until a flush, which may happen during commit. A catch around `persist` can therefore miss the failure entirely: the line that schedules the insert and the line that reports its failure need not be the same.

PostgreSQL introduces a second issue. When a statement fails inside an explicit transaction, the transaction is left failed until rollback, unless you recover with a rollback to a suitable savepoint, a recorded position within the transaction. Catching the Java exception does not change PostgreSQL’s state. A second write on the same transaction can fail even if the code treats the first failure as handled.

```mermaid
flowchart TD
    A["Registration caller"] --> B["Transaction boundary"]
    B --> C["Write and commit"]
    C -->|Success| D["Return CREATED"]
    C -->|Insert fails| E["Roll back transaction"]
    E --> F["Classify outside transaction"]
    F -->|Known duplicate| G["Return EMAIL_ALREADY_TAKEN"]
    F -->|Other failure| H["Propagate failure"]
```

1. **Registration caller** enters the **Transaction boundary**, the code that owns commit or rollback.
2. The **Transaction boundary** runs **Write and commit**. For JDBC, the insert normally executes at the repository call; for JPA, commit can trigger a flush.
3. On **Success**, the boundary completes the commit before **Return CREATED**.
4. If the **Insert fails** in the transaction body, the boundary takes **Roll back transaction** instead of continuing to use the failed transaction.
5. At **Classify outside transaction**, the caller handles the error after the failed transaction has been rolled back.
6. A **Known duplicate** takes **Return EMAIL_ALREADY_TAKEN** only if the caller can tie it to the email constraint.
7. An **Other failure** takes **Propagate failure**. A commit failure that is not a confirmed duplicate is not an email conflict either.

Here is the wrong shape for PostgreSQL. Assume Spring’s transaction infrastructure is enabled and the annotated method is called through its Spring proxy. If the insert is a duplicate, the method catches the exception inside the transaction and then attempts another write on the same failed transaction.

```java
package com.example.registration;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ContinueAfterDuplicateRegistration {

    private final RegistrationRepository repository;

    public ContinueAfterDuplicateRegistration(RegistrationRepository repository) {
        this.repository = repository;
    }

    @Transactional
    public void registerWithFallback(String email, String fallbackEmail) {
        try {
            repository.insert(email);
        } catch (DuplicateKeyException failure) {
            repository.insert(fallbackEmail); // Wrong: the PostgreSQL transaction has failed.
        }
    }
}
```

The corrected shape puts the catch outside the transaction it owns. `TransactionTemplate` runs a callback with a Spring transaction manager. This particular example chooses `PROPAGATION_REQUIRES_NEW`, meaning the registration write uses its own transaction even if a caller already has one. It is a separate entry point for cases where registration is deliberately independent, not a replacement for every call to `RegistrationService`.

```java
package com.example.registration;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

@Service
public class IndependentRegistrationService {

    private final RegistrationRepository repository;
    private final TransactionTemplate transaction;

    public IndependentRegistrationService(
            RegistrationRepository repository,
            PlatformTransactionManager transactionManager) {
        this.repository = repository;
        this.transaction = new TransactionTemplate(transactionManager);
        this.transaction.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
    }

    public RegistrationService.Outcome register(String email) {
        try {
            transaction.executeWithoutResult(status -> repository.insert(email));
            return RegistrationService.Outcome.CREATED;
        } catch (DuplicateKeyException failure) { // The failed insert has already been rolled back.
            return RegistrationService.Outcome.EMAIL_ALREADY_TAKEN;
        }
    }
}
```

That independence costs something. An outer rollback cannot undo a committed registration. Under load, a suspended outer transaction can keep its connection while the inner transaction needs another one. If enough callers hold outer connections while waiting for inner ones, the pool can run out. When registration must commit or roll back with other work, use a single transaction and classify the exception outside the boundary that owns that unit of work.

For a standalone insert that only needs to distinguish “created” from “already exists,” PostgreSQL can make the expected conflict a normal result. Target the specific constraint rather than telling the database to ignore every conflict. The update count distinguishes one inserted row from no inserted row.

```java
package com.example.registration;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class ConflictAwareRegistrationRepository {

    private final JdbcClient jdbcClient;

    public ConflictAwareRegistrationRepository(JdbcClient jdbcClient) {
        this.jdbcClient = jdbcClient;
    }

    public boolean insertIfAbsent(String email) {
        int insertedRows = jdbcClient.sql("""
                insert into registration (email) values (:email)
                on conflict on constraint registration_email_pk do nothing
                """)
                .param("email", email)
                .update();
        return insertedRows == 1; // Zero rows means this named conflict prevented the insert.
    }
}
```

This version trades SQL portability for a precise answer and avoids throwing an exception on the expected conflict. It does not avoid the database work of checking the unique index. If many requests target the same email, they can still wait on competing transactions. Keep the write transaction short and measure contention instead of assuming fewer exceptions means less database waiting.

Do not retry a duplicate-key failure simply because Spring translated it. Retrying the same insert after another request committed the email usually produces the same conflict. For failures that really are safe to retry, start a new transaction for each attempt, bound the number of attempts, and check that repeating the operation cannot duplicate an external effect such as sending a welcome email.

**Key points**
- A caught Java exception does not reset a failed PostgreSQL transaction.
- Catch outside the transaction that owns the failed work, including any flush at commit.
- Use an independent transaction only when independent commit is acceptable.
- For an expected PostgreSQL conflict, a targeted `ON CONFLICT` can be clearer than a catch.

## What Exception Translation Is NOT

```mermaid
flowchart LR
    A["Driver or provider failure"] --> B["Spring exception category"]
    B --> C["Transaction policy"]
    B --> D["Business decision"]
    B --> E["Operational diagnosis"]
```

1. A **Driver or provider failure** may be classified as a **Spring exception category**. If a translator cannot classify it, the original failure remains available, either directly or as a cause.
2. **Transaction policy** uses the exception that crosses the transaction boundary to decide whether to roll back. Classification is not itself a rollback.
3. **Business decision** uses the category and the operation’s context to decide what the caller should learn. Classification is not itself a business result.
4. **Operational diagnosis** uses the category, original cause, and operation context to investigate. Classification does not replace the original evidence.

### Not Transaction Management

Spring’s default declarative policy rolls back for an escaping `RuntimeException` or `Error`, not for a checked exception by default. A translated `DataAccessException` is unchecked, so it meets that default when it escapes a transactional method. It is the transaction interceptor that applies the policy, not the exception translator. If you catch the exception inside the method and return normally, you remove that signal without repairing a failed database transaction.

### Not an HTTP Status Mapping

An integrity violation might be an expected conflict, a broken application invariant, or a database rule the application did not anticipate. A blanket mapping from `DataIntegrityViolationException` to `409 Conflict` hides those differences. An HTTP layer can map `EMAIL_ALREADY_TAKEN` to `409` if that is the API contract. It should not expose the SQL or tell the caller which database role, constraint, or table was involved.

### Not a Replacement for Driver Diagnostics

Two failures in the same Spring category may need different fixes. When an unexpected failure reaches the application’s error-handling boundary, keep the exception chain so operators can inspect it. Record the operation name and request identifier, and use SQL state where useful. Avoid exposing credentials, bound values, or personal data in client responses and logs. Logging the same stack trace in the repository, service, and controller adds noise without adding evidence.

**Key points**
- Translation, rollback, and HTTP mapping are separate decisions.
- Map business outcomes to responses; don’t map every integrity failure to a conflict.
- Preserve useful causes for operators without exposing sensitive details to callers.

## Putting It All Together

Start with the database rule, not with the exception hierarchy. The registration table has one uniqueness rule, the repository performs one insert, and the service catches the narrow JDBC category for that insert. If the write later expands to several tables, or the repository moves from JDBC to JPA, recheck both assumptions: which operation can fail and where that failure reaches the caller.

Verify the distinction against PostgreSQL. These statements assume normal auto-commit in `psql`, and the deliberate duplicate is not wrapped in `BEGIN`. Use a test database so the insert cannot interfere with real registrations.

```sql
DELETE FROM registration WHERE email = 'translation-check@example.test';

INSERT INTO registration (email) VALUES ('translation-check@example.test');
INSERT INTO registration (email) VALUES ('translation-check@example.test');

INSERT INTO registration (email)
VALUES ('translation-check@example.test')
ON CONFLICT ON CONSTRAINT registration_email_pk DO NOTHING
RETURNING email;
```

The first insert creates the row. The second raises a unique violation with SQL state `23505`. The last statement succeeds and returns no rows because it handles that named conflict. Then call the Java service with a fresh address: the first call should return `CREATED`, and the second should return `EMAIL_ALREADY_TAKEN`. Repeat with two simultaneous calls to the same fresh address to verify the outcome under a race, then test a broken connection in a disposable environment to verify it does not look like a conflict.

```mermaid
flowchart TD
    A["Register an email"] --> B["PostgreSQL unique constraint"]
    B -->|Write accepted| C["CREATED"]
    B -->|Write rejected| D["Spring data access exception"]
    D -->|Known duplicate for this insert| E["EMAIL_ALREADY_TAKEN"]
    D -->|Anything else| F["Report unexpected failure"]
```

1. **Register an email** asks the repository to insert one row, without relying on a preliminary availability check.
2. The **PostgreSQL unique constraint** decides whether the write is allowed, even when two requests contend for the same email.
3. If the **Write accepted** branch completes successfully, the service returns **CREATED**.
4. If the **Write rejected** branch raises a JDBC error, Spring JDBC translates it to a **Spring data access exception**.
5. A **Known duplicate for this insert** becomes **EMAIL_ALREADY_TAKEN** because the schema and the write identify the failed rule.
6. **Anything else** reaches **Report unexpected failure**. The application’s error handler can report an unexpected failure and preserve the cause for investigation.

**Key points**
- Test both sides of the contract: duplicates produce a business outcome, infrastructure failures do not.
- Revisit the mapping when the schema, persistence provider, or transaction boundary changes.
- Let PostgreSQL enforce the rule, Spring classify the failure, and the service decide what it means.
