# The EntityManager

A support agent opens ticket `42` and changes its subject from “Billing issue” to “Duplicate charge.” In a JDBC implementation, you write a `SELECT` to load the ticket, copy the result into a Java object, and write an `UPDATE` to save the new subject. If you need the ticket again during the same operation, you decide whether to reuse that object or read the row again.

With Jakarta Persistence, or JPA, you describe how a Java class maps to a database table. An instance of that mapped class is called an *entity*. Hibernate is the JPA provider in this application: it implements the API and turns operations on the entity into SQL.

Now the service loads ticket `42`, changes its subject, and returns. The service does not call an update method. Hibernate still writes the change, because the ticket is *managed*: it belongs to a *persistence context*, the set of entity instances Hibernate is tracking for this unit of work.

The question is no longer “Where should I write the update statement?” It is “Who is tracking this object, and when does that tracking stop?” The answer explains why the same setter can save a change inside one method and do nothing to the database inside another.

**An `EntityManager` is the Jakarta Persistence interface you use to find, track, and change entities through a persistence context.**

## Start With One Ticket

An entity has a persistent identity: its mapped type and identifier distinguish it from other entities. In this lesson, `Ticket` with ID `42` corresponds to the row with `id = 42` in the `tickets` table. Within one persistence context, two ordinary lookups of that same entity resolve to the same managed Java instance, not two independent copies you have to reconcile.

A *transaction* is the boundary within which database work commits as a unit or is rolled back. In the usual Spring Boot setup with a single JPA database, a service method marked `@Transactional` starts or joins a transaction when called through Spring. In this lesson, each public service call is the business operation, and calls that join an existing transaction share that transaction’s persistence context.

```mermaid
flowchart LR
    A["Rename ticket 42"] --> B["Service transaction"]
    B --> C["EntityManager finds Ticket"]
    C --> D["Managed Ticket in context"]
    D --> E["Change subject"]
    E --> F["Flush writes UPDATE"]
    F --> G["Commit makes change durable"]
```
1. **Rename ticket 42** is the complete business request, not a request to run an isolated SQL statement.
2. **Service transaction** groups the load and change so they succeed or fail together.
3. **EntityManager finds Ticket** asks for the entity by its type and identifier. Hibernate reads the row if it needs to.
4. **Managed Ticket in context** is the Java object Hibernate tracks for that identity.
5. **Change subject** calls an ordinary Java method on the managed object; the method itself does not send SQL.
6. **Flush writes UPDATE** synchronizes pending changes with the database. A *flush* sends SQL but does not commit the transaction.
7. **Commit makes change durable** completes the transaction. If the transaction rolls back instead, the flushed update is undone.

Here is the mapping. It uses an assigned ID: the caller supplies the ticket number rather than asking the database to generate it. That keeps identifier generation out of the example. With `@Id` on a field, JPA uses field access, so neither the identifier nor the subject needs a public setter for Hibernate to load it.

```java
package com.example.tickets;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

import java.util.Objects;

@Entity
@Table(name = "tickets")
public class Ticket {

    @Id
    private Long id;

    @Column(nullable = false, length = 200)
    private String subject;

    protected Ticket() {
    }

    public Ticket(long id, String subject) {
        this.id = id;
        rename(subject);
    }

    public Long id() {
        return id;
    }

    public String subject() {
        return subject;
    }

    public void rename(String newSubject) {
        Objects.requireNonNull(newSubject, "subject");
        if (newSubject.isBlank() || newSubject.length() > 200) {
            throw new IllegalArgumentException("Subject must contain 1 to 200 characters");
        }
        this.subject = newSubject;
    }
}
```

The protected no-argument constructor is for the provider. Application code uses the public constructor, which applies the same rule to a new subject that `rename` applies to an existing one. Constructing a `Ticket` with `new` does not register it with Hibernate or insert a row. That separation lets you construct and validate the object before asking JPA to manage it.

`EntityManager` gives you several distinct ways to express intent. `find` looks up one entity by primary key and returns `null` if it does not exist. `persist` makes a new entity managed and schedules its insertion. `remove` marks a managed entity for deletion. For a new or detached argument, `merge` copies its state into a managed instance and returns that instance; the argument itself does not become managed. If the argument is already managed, `merge` returns it. For a ticket you just loaded inside a write transaction, you need `find` and `rename`, not `merge`.

**Key points**
- The persistence context tracks one managed instance per entity identity.
- A Java object is not managed merely because its class has `@Entity`.
- Flushing sends SQL; committing completes the transaction.

## Put the Boundary in the Service

Use `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver in the Boot application. Put the Boot application class in `com.example` or `com.example.tickets` so its default scanning covers the example. The service uses Jakarta Persistence directly; you do not need a Spring Data repository interface to use the starter.

A *proxy* is an object that implements the same API as its target but can choose where to send each method call. With one JPA `EntityManagerFactory` in the usual Boot setup, the `EntityManager` you inject is a shared Spring proxy. The factory creates actual entity managers; the proxy delegates to the one associated with the current transaction. This is why a singleton service bean can hold the injected reference without sharing a single Hibernate session across requests.

```java
package com.example.tickets;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.Optional;

@Service
public class TicketService {

    private final EntityManager entityManager;

    public TicketService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public TicketView open(long id, String subject) {
        Ticket ticket = new Ticket(id, subject);
        entityManager.persist(ticket);
        return TicketView.from(ticket);
    }

    @Transactional
    public TicketView rename(long id, String subject) {
        Ticket ticket = requireTicket(id);
        ticket.rename(subject); // The managed instance already belongs to this transaction.
        return TicketView.from(ticket);
    }

    @Transactional(readOnly = true)
    public Optional<TicketView> lookup(long id) {
        return Optional.ofNullable(entityManager.find(Ticket.class, id))
                .map(TicketView::from);
    }

    @Transactional
    public void delete(long id) {
        entityManager.remove(requireTicket(id));
    }

    private Ticket requireTicket(long id) {
        Ticket ticket = entityManager.find(Ticket.class, id);
        if (ticket == null) {
            throw new IllegalArgumentException("No ticket with id " + id);
        }
        return ticket;
    }

    public record TicketView(long id, String subject) {

        static TicketView from(Ticket ticket) {
            return new TicketView(ticket.id(), ticket.subject());
        }
    }
}
```

`TicketView` is a *data transfer object*, or DTO: a value carrying the data the caller needs without carrying a managed entity. `lookup` uses `Optional.empty()` for a missing row, while `rename` and `delete` reject a missing ticket because they cannot carry out the requested operation. In an HTTP application, the web layer can translate those outcomes into appropriate responses.

```mermaid
flowchart LR
    A["Another Spring bean"] --> B["TicketService proxy"]
    B --> C["TicketService method"]
    C --> D["Shared EntityManager"]
    D --> E["Transaction EntityManager"]
    C --> F["TicketView"]
    F --> B
    B --> G["Caller receives value"]
```
1. **Another Spring bean** calls the Spring-managed `TicketService`, rather than constructing it with `new`.
2. **TicketService proxy** intercepts the call and starts a transaction or joins the one already in progress.
3. **TicketService method** runs the business logic and calls the **Shared EntityManager**.
4. **Shared EntityManager** locates the **Transaction EntityManager**, which owns the persistence context for these operations.
5. **TicketService method** copies the values into **TicketView** and returns that value to the **TicketService proxy**.
6. **TicketService proxy** completes the transaction if it started it. **Caller receives value** only if that call completes successfully. If the service joined an outer transaction, the outer boundary decides when to commit.

In `open`, `persist` registers the new object for insertion. It does not promise that the `INSERT` has already run when `persist` returns. If another ticket already has ID `42`, the operation can fail when Hibernate flushes or when the transaction completes. In `delete`, the lookup supplies the managed instance that `remove` expects. The delete also need not execute at that line.

In `rename`, the method computes a result before the proxy attempts to commit. That timing matters: a normal return from the Java method body does not rule out a database failure. If the service owns the transaction, a commit failure is an exception to the caller, not a successfully returned DTO.

For these examples, create the table in a scratch PostgreSQL database before starting the app. In a team application, put the same DDL in the schema migration process rather than asking every developer or deployment to run it manually.

```sql
create table tickets (
    id bigint primary key,
    subject varchar(200) not null
);

insert into tickets (id, subject) values (42, 'Billing issue');
```

Use `application.yml` to connect to that database and validate the mapping against the existing schema. Validation checks compatibility; it does not create the table. Disabling Open EntityManager in View means the web layer does not keep a request-scoped entity manager open after the service transaction.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/tickets
    username: ${DB_USER}
    password: ${DB_PASSWORD}
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: validate
```

**Key points**
- Put `@Transactional` on the service operation that must succeed or fail as a unit.
- Inject the shared `EntityManager`; let Spring own the actual entity manager’s lifetime.
- Return a value that the caller can use without a persistence context.

## Under the Hood

There are two different proxies in the call path. One wraps `TicketService` and controls transactions. The other implements `EntityManager` and routes JPA calls. The first decides *when* there is a transaction; the second finds *which* entity manager should handle `find`, `persist`, or `remove`.

### What is built at startup

Spring’s `LocalContainerEntityManagerFactoryBean` integrates the JPA provider with the application. Hibernate builds mapping metadata from `Ticket` and the other mapped types, and constructs its `SessionFactory`, which also implements JPA’s `EntityManagerFactory`. The factory is designed for reuse across threads. A Hibernate `Session`, which also implements `EntityManager`, is a shorter-lived object for one unit of work and is not safe to share across threads.

Spring prepares the shared `EntityManager` proxy using `SharedEntityManagerCreator`. It also applies transaction advice to `TicketService`: *advice* is the work a proxy performs before and after calling the service method. At this point Hibernate knows that `Ticket` maps to `tickets`, but it has not loaded ticket `42` into a persistence context for a future request.

### What happens on a call

Assume the call to `rename(42L, "Duplicate charge")` comes from another bean on one request thread, with no existing transaction. Also assume the ticket exists, the persistence context starts empty, and no shared entity cache supplies the row. The following sequence shows the important calls; JDBC is the Java API Hibernate uses to talk to PostgreSQL.

```mermaid
sequenceDiagram
    participant TX as Tx advice
    participant SVC as TicketService
    participant EM as Shared EM
    participant SES as Hibernate Session
    participant DB as PostgreSQL
    participant TM as JpaTransactionManager
    participant TSM as TransactionSynchronizationManager
    TX->>TM: Start transaction
    TM->>SES: Begin JPA transaction
    TM->>TSM: Bind EntityManagerHolder under factory key
    TM-->>TX: Return transaction status
    TX->>SVC: Call rename
    SVC->>EM: find Ticket 42
    EM->>SES: Delegate find
    SES->>DB: SELECT ticket 42
    DB-->>SES: Return row
    SES-->>EM: Return managed Ticket
    EM-->>SVC: Return managed Ticket
    SVC->>SVC: Change subject and copy view
    SVC-->>TX: Return view
    TX->>TM: Request commit
    TM->>SES: EntityTransaction.commit()
    SES->>DB: Flush UPDATE through JDBC
    SES->>DB: Commit through JDBC
    DB-->>SES: Confirm commit
    SES-->>TM: Commit succeeded
    TM->>TSM: Unbind EntityManagerHolder
    TM->>SES: Close session
    TM-->>TX: Completion succeeded
```
1. **Tx advice** starts the transaction and binds **Hibernate Session** to the current thread through Spring’s transaction infrastructure.
2. **Tx advice** calls the actual **TicketService** method, now inside that transaction.
3. **TicketService** asks **Shared EM** to find `Ticket` `42`; **Shared EM** delegates the lookup to the bound **Hibernate Session**.
4. **Hibernate Session** finds no existing managed instance and sends a `SELECT` to **PostgreSQL**, which returns the matching row.
5. **Hibernate Session** builds and registers the managed `Ticket`, then returns it through **Shared EM** to **TicketService**. Neither proxy copies the entity.
6. **TicketService** changes the subject on that object, copies its values into a view, and returns the view to **Tx advice**.
7. **Tx advice** requests commit. **Hibernate Session** flushes the pending `UPDATE` to **PostgreSQL**, then commits the database transaction.
8. **PostgreSQL** confirms the commit. **Hibernate Session** reports success, and **Tx advice**, through Spring’s transaction manager, unbinds and closes the session it acquired for this call. The caller can now receive the view.

The entry point on the transaction side is `TransactionInterceptor`. It reads the transaction settings for the method and uses the configured transaction manager. For local JPA transactions, `JpaTransactionManager` obtains an entity manager from the factory when it needs a new one, begins the JPA transaction, and binds an `EntityManagerHolder` under the factory key in `TransactionSynchronizationManager`. The resource map is associated with the current thread, so the service does not have to pass a session parameter through all its methods. It also means this transaction does not automatically follow work you hand to another thread.

On the persistence side, Hibernate’s `SessionImpl` handles the lookup. The session’s `StatefulPersistenceContext` maintains an identity map keyed by `EntityKey`, which represents the persistent identity. It also tracks per-entity information in `EntityEntry` records. The identity map is why a second `find` in the same context can return the exact same Java reference without selecting the row again. For an ordinary writable load, Hibernate also retains the loaded property values it needs to detect changes.

When the transaction commits in this example, `JpaTransactionManager` calls `EntityTransaction.commit()`. Hibernate’s flush process checks managed entities for changes, a process called *dirty checking*. For this simple entity, Hibernate can compare the current subject with the loaded value. It queues an update through its `ActionQueue` and executes the SQL through JDBC. PostgreSQL applies it inside the still-open database transaction. Only after the database commit succeeds is the change committed.

Flush is not exclusive to commit. You can request it with `entityManager.flush()` inside a transaction. Hibernate can also flush before a query when pending changes could affect its result. That keeps a query from returning an answer that ignores relevant writes you have already requested. Neither kind of early flush guarantees a successful commit: a later error can still cause a rollback.

### See It Yourself

Temporarily add these logger settings to `application.yml` in the scratch app. SQL logging shows statements, and bind logging shows values bound to statement parameters. Do not leave parameter logging on in production: a ticket subject can contain customer data.

```yaml
logging:
  level:
    org.springframework.orm.jpa.JpaTransactionManager: DEBUG
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Call `TicketService.rename` through the injected Spring bean with ID `42` and a subject different from the one in the database. Expect a `SELECT` and an `UPDATE` with SQL shaped like this; generated aliases and formatting can vary.

```sql
select id, subject from tickets where id = ?;
update tickets set subject = ? where id = ?;
```

Set a breakpoint on `ticket.rename(subject)` and step over it. At that point the Java object has changed, but for this example the `UPDATE` has not run. A second breakpoint in `JpaTransactionManager.doCommit` lets you watch the update execute after the service method returns. Run the rename again with the same subject to see the contrast: Hibernate still loads the ticket for the new transaction, but there is no changed subject to update.

**Key points**
- Spring builds the factory and proxies at startup; the transaction gets its own persistence context at run time.
- The identity map explains why repeated primary-key lookups can return the same object.
- Dirty checking detects changes at flush; the transaction manager controls when the unit of work completes.

## Keep the Transaction Honest

The most useful mistake to recognize is a load in one transaction followed by a change after it ends. A *detached* entity is a Java object that still has its state and identity but no longer belongs to the persistence context that loaded it. Its methods still run. Hibernate just is not watching them.

This runnable comparison assumes that `rename` is invoked with no outer transaction, that ticket `42` exists, and that Open EntityManager in View is off as configured above. The call to the reader crosses a Spring proxy, so the read transaction really does start and finish before the change. The mistake is not a missing lookup or a broken setter; the transaction covers the wrong work.

```java
package com.example.tickets;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class TicketReader {

    private final EntityManager entityManager;

    public TicketReader(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public Ticket load(long id) {
        Ticket ticket = entityManager.find(Ticket.class, id);
        if (ticket == null) {
            throw new IllegalArgumentException("No ticket with id " + id);
        }
        return ticket;
    }
}
```

```java
package com.example.tickets;

import org.springframework.stereotype.Service;

@Service
public class BrokenTicketEditor {

    private final TicketReader ticketReader;

    public BrokenTicketEditor(TicketReader ticketReader) {
        this.ticketReader = ticketReader;
    }

    public String rename(long id, String subject) {
        Ticket ticket = ticketReader.load(id);
        ticket.rename(subject); // Wrong: the read transaction has already ended.
        return ticket.subject();
    }
}
```

Calling `BrokenTicketEditor.rename(42L, "Duplicate charge")` returns the new string, which makes the bug easy to miss in a test that only checks the return value. Re-read the database from a separate transaction and the old subject is still there. The correct comparison is `TicketService.rename`: load, validate, and change the ticket inside one write transaction. Check the result by reading again after that transaction completes.

```mermaid
flowchart TD
    A["Load Ticket 42"] --> B{"Context open for the write"}
    B -->|No| C["Detached Ticket"]
    C --> D["Only the Java object changes"]
    B -->|Yes| E["Managed Ticket"]
    E --> F["Flush updates row"]
    F --> G{"Commit succeeds"}
    G -->|Yes| H["New subject persists"]
    G -->|No success confirmed| I["Report error; write outcome may be unknown"]
```
1. **Load Ticket 42** produces the entity that the application intends to edit.
2. **Context open for the write** asks whether the ticket is still managed by the active write transaction when you change it.
3. On **No**, **Detached Ticket** is just an object in application memory. **Only the Java object changes** because no persistence context tracks that edit.
4. On **Yes**, **Managed Ticket** is tracked. **Flush updates row** when the subject changed and Hibernate synchronizes it.
5. **Commit succeeds** asks whether the commit was confirmed. On **Yes**, **New subject persists**. If success is not confirmed, report the error without assuming the write failed. A confirmed rollback undoes the pending update, but a lost connection during commit can leave the outcome unknown.

Moving the annotation to a helper inside the same class can introduce a different bug. In Spring’s default proxy mode, a method that calls `this.writeTicket(...)` does not pass through the transactional proxy. Annotate the public service entry point that another bean calls, as in `TicketService`, or put a genuinely separate transactional operation on another bean. Keep advised methods non-final when using class-based proxies.

Treat `readOnly = true` as an instruction for a read operation, not as an authorization rule. It is a hint that Spring and the provider can use to adjust behavior, and PostgreSQL rejects writes when the connection is operating in a read-only transaction. Use a normal write transaction for mutations rather than relying on what a particular database or provider combination happens to permit.

Transaction size affects both application and database capacity. Loading thousands of tickets into one persistence context retains managed instances and change-tracking information until they are cleared or the context closes. If you flush early and then wait for a remote call, the database can hold row locks while you wait; a concurrent editor then waits on your transaction, and enough such requests can tie up the connection pool. Keep remote waiting out of a write transaction and do not use a whole import as the default transaction boundary.

A failed flush is not a signal to catch the exception and carry on using the same context. Let the failed unit roll back and start a new transaction if the operation can safely be retried. Spring’s default rollback rules cover `RuntimeException` and `Error`, not every checked exception. For a checked exception that must abort the write, declare the rule explicitly, for example `@Transactional(rollbackFor = java.io.IOException.class)` on the service method that can throw it.

**Key points**
- A successful setter call on a detached entity is not a database write.
- In proxy mode, a self-call does not start a new Spring transaction.
- Use short write transactions, and do not continue using a context after a failed flush.

## What the EntityManager Is NOT

```mermaid
flowchart TD
    A["EntityManager"] --> B["Not an application cache"]
    A --> C["Not a shared native session"]
    A --> D["Not a concurrency policy"]
```
1. **EntityManager** is the API for working with entities through a particular persistence context.
2. **Not an application cache** means its identity map does not promise reuse across separate service transactions.
3. **Not a shared native session** means the injectable proxy is not permission to share a concrete Hibernate session between threads.
4. **Not a concurrency policy** means tracking object changes does not decide what should happen when two users edit the same row.

### Not an Application Cache

The persistence context is sometimes called the *first-level cache*: an ordinary primary-key lookup can reuse an entity already managed there. This is primarily an identity guarantee. An application-wide cache has a different job: it shares information between units of work and needs rules about when that information stops being trustworthy. The context does not give you that behavior.

Nor does the identity map mean every repeat query avoids SQL. A search for all tickets with a given subject must determine which rows match. Hibernate can return already managed objects for matching identities, yet still execute the search. Use the context to keep one coherent set of objects for a transaction, not to promise a fixed query count across requests.

### Not a Shared Native Session

The shared Spring proxy is suitable for injection into singleton beans because it resolves the transaction’s entity manager for each call. The actual entity manager is not thread-safe. Do not extract a native Hibernate `Session` and store it in a singleton field. Do not close the injected entity manager to try to end your transaction; Spring controls that lifetime. If another thread needs to edit a ticket, pass the ID and have the worker start its own unit of work.

### Not a Concurrency Policy

Two transactions can each load `Ticket` `42` into their own context. Both may begin with “Billing issue,” and both can decide to change it. The example has no version check. If both updates succeed, one can overwrite the other even though both transactions used `EntityManager` correctly.

If silently replacing someone else’s edit is unacceptable, use a concurrency rule. *Optimistic locking* adds a version check so that an update fails when the version read earlier no longer matches the row. JPA’s `@Version` is the usual starting point. Choosing how to report or resolve that conflict is a business decision, not something the identity map can infer.

**Key points**
- The identity map is local to a persistence context, not shared across requests.
- Share the Spring proxy reference, not a concrete session or managed entity between threads.
- Use a version check or another explicit rule when concurrent edits must not overwrite each other.

## Putting It All Together

Use the entity manager when your operation needs to work with mapped objects in a transaction. For the support workflow, accept the ticket ID and new subject, load the managed ticket, apply its rule, and return a view. There is no separate “save” step for an existing managed ticket. The important steps are keeping the mutation inside the transaction and checking that the transaction completed.

```mermaid
flowchart LR
    A["Ticket ID and subject"] --> B["Transactional service"]
    B --> C{"Ticket exists"}
    C -->|No| D["Reject rename"]
    C -->|Yes| E["Rename managed Ticket"]
    E --> F["Flush and commit"]
    F --> G["Return TicketView"]
```
1. **Ticket ID and subject** carry the requested change without sending a managed entity across layers.
2. **Transactional service** starts the unit of work for this standalone call and uses `find` to load the ticket.
3. **Ticket exists** checks the outcome of `find`. On **No**, **Reject rename** raises the missing-ticket error instead of inserting a new row.
4. On **Yes**, **Rename managed Ticket** validates and applies the change while Hibernate still tracks the object.
5. **Flush and commit** writes a changed subject and finishes the transaction. A failure at this point goes to the caller as an error.
6. **Return TicketView** gives the caller the subject and ID after successful completion of the standalone write.

Verify the design from outside the transaction. In the scratch database, first read the seeded row. Call the Spring-managed `TicketService.rename(42L, "Duplicate charge")`, then repeat the same query from a separate PostgreSQL session. An ordinary `find` in the same persistence context can return the changed managed object without querying the database. Even a SQL read inside the write transaction can see its own uncommitted changes. A separate read after the transaction completes checks what actually committed.

```sql
select id, subject
from tickets
where id = 42;
```

Repeat with a blank subject. `Ticket.rename` rejects it before assigning the field, and the previous committed subject remains. Then try `BrokenTicketEditor.rename` with a different valid subject: the method returns that different value, but the database query still sees the previous committed subject. These checks separate three outcomes that can otherwise look alike: a committed write, a rejected write, and an edit that never reached the database.

You do not have to use `EntityManager` directly for every operation. A Spring Data repository can take care of routine lookups while the service still defines the transaction. And if the job is a set-based operation, such as changing a category on every matching ticket, loading thousands of entities just to call a setter on each one can be the wrong design. Use managed entities when the work benefits from applying rules to individual objects; choose a set-based approach when the database can express the whole change and you do not need per-object behavior.

**Key points**
- Load and change an existing entity in the same write transaction.
- Use `persist` for a new entity; do not use `merge` as a reflex after `find`.
- Verify committed state with a separate read, not just the returned object.
