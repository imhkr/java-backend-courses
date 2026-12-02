# Long Conversations and Detached Entities

At 10:00, Maya opens invoice `42` to correct its reference. The application reads `PO-481` from PostgreSQL and sends it to her browser. Maya leaves the form open while she checks the purchase order.

At 10:03, Leo corrects the same invoice to `PO-482`. At 10:05, Maya submits `PO-483` from the form she opened earlier. The server has to answer a question the form alone cannot answer: is Maya still editing the invoice she saw?

Keeping a database transaction—the unit of work that commits or rolls back together—open while Maya thinks is not the answer. A slow tab, dropped connection, or abandoned form would determine how long the server holds database resources. The five-minute interaction needs two short transactions, not one five-minute transaction.

Instead, the server sends an edit snapshot: the fields Maya needs and a version number that identifies the revision she saw. On save, it loads the invoice again, checks that revision, and changes only the reference. If Leo has changed the invoice, the server returns a conflict instead of silently overwriting his work.

A persistence context is the set of entity instances that a JPA `EntityManager` tracks. An invoice instance left over after its context closes is *detached*: it is still a Java object, but JPA no longer tracks edits to it. The browser does not need that object at all; it needs the snapshot.

**A long conversation is one user task that spans multiple database transactions.** In this editor, the transactions stay short, and a versioned snapshot and draft carry state between them.

## The Gap Between Read and Save

A *managed entity* is an entity instance that belongs to an active persistence context. If you change one of its persistent fields, Hibernate can detect the change and write it to the database. The same setter on a detached instance changes only the Java object. The setter does not open a transaction, run SQL, or schedule an update in some future context.

An *edit snapshot* is a copy of the values a user saw, not a live entity. Its version is a concurrency token: it tells the server which revision the user based the edit on. It does not tell the server what the user may change or whether the user is allowed to change it. The server still has to check permission and interpret the requested operation.

```mermaid
flowchart LR
    Form["Open form"] --> Read["Read transaction"]
    Read --> Snapshot["Snapshot with version 7"]
    Snapshot --> Draft["Browser draft"]
    Draft --> Save["Save transaction"]
    Save --> Decision{"Version still 7?"}
    Decision -->|Yes| Attempt["Apply command and flush"]
    Decision -->|No| Conflict["Report conflict"]
```
1. **Open form** triggers the **Read transaction**, which loads the invoice and copies only the data the editor needs.
2. The **Read transaction** produces a **Snapshot with version 7**. The transaction ends before the user starts editing.
3. The snapshot becomes a **Browser draft**. Maya can keep it for five minutes without holding a database connection or keeping an entity managed.
4. Submitting the **Browser draft** starts the **Save transaction**, which loads the current invoice and asks **Version still 7?**
5. A yes leads to **Apply command and flush**. If Hibernate issues an update, its SQL checks the version because another transaction could write after the Java comparison. If Hibernate detects no change, there may be no update or second version check.
6. A no leads to **Report conflict**. The server does not apply the draft to a revision the user has not seen.

There are two separate checks here. The application checks whether the draft was already stale when it loaded the invoice. The database update checks whether that freshly loaded invoice became stale before the write. Removing the first check lets a stale form overwrite an already committed edit. Removing the second leaves a race between the Java comparison and the SQL update.

You do not need this protocol for every write. A command that says “set the delivery flag” might be valid against the current state, regardless of what a user saw earlier. But if the meaning is “replace the reference I reviewed,” the original version is part of the command. Decide that based on the operation, not on whether the request happens to come from a form.

**Key points**
- A detached entity is a Java object that JPA no longer tracks.
- Keep the draft and the version across requests, not the database transaction.
- The application version check and the versioned SQL update catch different races.

## Implement the Edit as a Command

Use the Spring Boot MVC and JPA starters, `spring-boot-starter-webmvc` and `spring-boot-starter-data-jpa`, with the PostgreSQL JDBC driver. The example assumes a servlet application with Boot’s normal transaction management, an `invoice` table managed by a schema migration, and a fixture row with ID `42`, version `7`, and reference `PO-481`. The database columns match the entity fields: `id` and `version` are `bigint`, and `reference` is a non-null string of at most 40 characters.

In `application.yml`, disable Open EntityManager in View. This option otherwise lets the web request keep a persistence context open beyond the service transaction. Turning it off makes the service return everything the caller needs without relying on a context during response rendering. It does not control how long a browser tab stays open.

```yaml
spring:
  jpa:
    open-in-view: false
```

```mermaid
flowchart LR
    Editor["Invoice editor"] -->|GET| Controller["InvoiceController"]
    Controller -->|read| Service["InvoiceEdits"]
    Service -->|snapshot| Controller
    Controller -->|JSON| Editor
    Editor -->|PUT reference and version| Controller
    Controller -->|replace| Service
    Service -->|result or conflict| Controller
    Controller -->|200 or 409| Editor
```
1. The **Invoice editor** sends a `GET` to **InvoiceController** to open the form.
2. **InvoiceController** calls `read` on **InvoiceEdits**. That service loads the invoice within a short transaction.
3. **InvoiceEdits** returns a snapshot to **InvoiceController**, which sends it as JSON to the **Invoice editor**. The snapshot contains values, not a managed entity.
4. The **Invoice editor** sends a `PUT` with the replacement reference and the version from that snapshot.
5. **InvoiceController** calls `replace` on **InvoiceEdits**, which checks the version and applies the requested change to a freshly loaded entity.
6. **InvoiceEdits** returns a result or propagates a conflict to **InvoiceController**. The **Invoice editor** receives `200` on success or `409` when the write conflicts with a newer revision.

The entity exposes one operation for the field this editor can change. `@Version` makes `version` a provider-managed field: Hibernate reads and updates it as part of optimistic locking, which detects conflicting writes without holding a row lock during user think time. The submitted version is never assigned to the entity.

```java
package com.example.invoice;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;

@Entity
@Table(name = "invoice")
public class Invoice {
    @Id
    private Long id;

    @Version
    @Column(nullable = false)
    private long version;

    @Column(nullable = false, length = 40)
    private String reference;

    protected Invoice() {
    }

    public long version() {
        return version;
    }

    public String reference() {
        return reference;
    }

    public void changeReference(String replacement) {
        if (replacement == null || replacement.isBlank()
                || replacement.codePointCount(0, replacement.length()) > 40) {
            throw new IllegalArgumentException("Reference must be non-blank and at most 40 characters");
        }
        reference = replacement;
    }
}
```

`InvoiceEdits.View` is the snapshot. `InvoiceEdits.ReplaceReference` is the command: it contains what the caller wants changed and the version that change was based on. Use `Long` for the request version so an omitted value is distinguishable from a legitimate version `0`. Both types are records that carry values and do not depend on Hibernate.

```java
package com.example.invoice;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class InvoiceEdits {
    private final EntityManager entities;

    public InvoiceEdits(EntityManager entities) {
        this.entities = entities;
    }

    @Transactional(readOnly = true)
    public View read(long id) {
        return view(id, requireInvoice(id));
    }

    @Transactional
    public View replace(long id, ReplaceReference command) {
        if (command.expectedVersion() == null) {
            throw new IllegalArgumentException("expectedVersion is required");
        }

        Invoice invoice = requireInvoice(id);
        if (invoice.version() != command.expectedVersion().longValue()) {
            throw new StaleEdit(id);
        }

        invoice.changeReference(command.reference());
        entities.flush(); // Execute any pending update before copying its version.
        return view(id, invoice);
    }

    private Invoice requireInvoice(long id) {
        Invoice invoice = entities.find(Invoice.class, id);
        if (invoice == null) {
            throw new MissingInvoice(id);
        }
        return invoice;
    }

    private static View view(long id, Invoice invoice) {
        return new View(id, invoice.version(), invoice.reference());
    }

    public record View(long id, long version, String reference) {
    }

    public record ReplaceReference(Long expectedVersion, String reference) {
    }

    public static final class StaleEdit extends RuntimeException {
        public StaleEdit(long id) {
            super("Invoice %d changed after the form was opened".formatted(id));
        }
    }

    public static final class MissingInvoice extends RuntimeException {
        public MissingInvoice(long id) {
            super("Invoice %d was not found".formatted(id));
        }
    }
}
```

The explicit `flush()` synchronizes pending changes with the database; it is not a commit. Here it also makes the new version available before the service constructs the response. If the replacement is identical and Hibernate finds nothing dirty, there may be no update and no version increment. This endpoint treats that as a no-op, not as a promise to reserve the revision against another writer.

The controller calls the service through its Spring-managed bean, so the transaction interceptor runs. It handles exceptions outside the service transaction. The example focuses on the write protocol; in a real application, scope the invoice lookup to the authenticated caller’s permissions before returning invoice data or reporting a version conflict.

```java
package com.example.invoice;

import jakarta.persistence.OptimisticLockException;
import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/invoices")
public class InvoiceController {
    private final InvoiceEdits edits;

    public InvoiceController(InvoiceEdits edits) {
        this.edits = edits;
    }

    @GetMapping("/{id}/reference")
    public InvoiceEdits.View read(@PathVariable("id") long id) {
        return edits.read(id);
    }

    @PutMapping("/{id}/reference")
    public InvoiceEdits.View replace(
            @PathVariable("id") long id,
            @RequestBody InvoiceEdits.ReplaceReference command) {
        return edits.replace(id, command);
    }

    @ExceptionHandler({
        InvoiceEdits.StaleEdit.class,
        OptimisticLockException.class,
        OptimisticLockingFailureException.class
    })
    public ProblemDetail conflict() {
        return ProblemDetail.forStatusAndDetail(
                HttpStatus.CONFLICT,
                "The invoice changed. Reload it and review your draft before saving.");
    }

    @ExceptionHandler(InvoiceEdits.MissingInvoice.class)
    public ProblemDetail missing(InvoiceEdits.MissingInvoice failure) {
        return ProblemDetail.forStatusAndDetail(HttpStatus.NOT_FOUND, failure.getMessage());
    }

    @ExceptionHandler(IllegalArgumentException.class)
    public ProblemDetail invalid(IllegalArgumentException failure) {
        return ProblemDetail.forStatusAndDetail(HttpStatus.BAD_REQUEST, failure.getMessage());
    }
}
```

This code intentionally does not call `persist()`, `merge()`, or a repository `save()` on the write path. `find()` already returned a managed invoice. Changing that instance is enough; flushing detects the change. The reference editor cannot accidentally apply fields it did not ask to edit because those fields never enter the command.

**Key points**
- Return a snapshot and accept a command, rather than accepting an entity from the caller.
- Compare the submitted version, but let Hibernate manage the entity’s version field.
- Flush before creating the response when it must include the updated version.

## Under the Hood

At startup, Spring reads `@Transactional` metadata and creates a proxy, an object that intercepts calls to the `InvoiceEdits` bean. Boot’s JPA setup provides a shared `EntityManager` proxy for constructor injection. The two proxies do different jobs: the service proxy decides where the transaction starts and ends; the `EntityManager` proxy routes persistence calls to the manager associated with that transaction. A singleton service can hold the shared proxy without sharing one mutable Hibernate session among all requests.

At runtime, the servlet worker handling the request calls the service proxy. Spring’s `TransactionInterceptor` delegates transaction creation to `JpaTransactionManager`. For the new transaction in this example, the manager opens an `EntityManager` from the factory, begins the JPA transaction, and binds the manager to the current thread through `TransactionSynchronizationManager`. Later, the shared `EntityManager` proxy finds that manager on the same thread. The persistence context belongs to that transaction’s work; it is not a cache keyed by browser session.

```mermaid
sequenceDiagram
    participant Web as MVC
    participant Tx as Spring Tx
    participant Edit as InvoiceEdits
    participant ORM as Hibernate
    participant DB as PostgreSQL
    Web->>Tx: Call replace
    Tx->>ORM: Open manager and begin
    Tx->>Edit: Invoke target method
    Edit->>ORM: Find invoice
    ORM->>DB: Select invoice row
    DB-->>ORM: Row at version 7
    ORM-->>Edit: Managed invoice
    Edit->>Edit: Check version and edit
    Edit->>ORM: Flush changes
    ORM->>DB: Update if version is 7
    DB-->>ORM: One row updated
    ORM-->>Edit: Flush returns
    Edit-->>Tx: Snapshot at version 8
    Tx->>ORM: Commit transaction
    ORM->>DB: Commit
    DB-->>ORM: Commit acknowledged
    ORM-->>Tx: Commit returns
    Tx-->>Web: Return saved snapshot
```
1. **MVC** calls `replace` through **Spring Tx**, the interceptor and transaction manager acting together. **Spring Tx** asks **Hibernate** to open the manager and begin the transaction, then invokes the target method on **InvoiceEdits**.
2. **InvoiceEdits** asks **Hibernate** to find the invoice. With no cached row in this example, **Hibernate** reads it from **PostgreSQL**, receives version `7`, and returns a managed invoice.
3. **InvoiceEdits** checks the command’s version against `7` and edits the reference. The setter changes Java state, not the database row.
4. **InvoiceEdits** requests a flush. **Hibernate** detects the change and sends **PostgreSQL** an update conditional on version `7`. **PostgreSQL** reports that one row was updated.
5. **Hibernate** returns from the flush with the new version on the managed instance. **InvoiceEdits** copies that value into a snapshot at version `8` and returns it to **Spring Tx**.
6. **Spring Tx** asks **Hibernate** to commit. **Hibernate** commits through PostgreSQL’s JDBC connection, **PostgreSQL** acknowledges the commit, and **Hibernate** returns control to **Spring Tx**. After transaction cleanup, **Spring Tx** returns the saved snapshot to **MVC**. A flush alone would not have justified telling the client the write succeeded.

Inside Hibernate, the JPA `EntityManager` is backed by a Hibernate `Session`. On a database load, the session’s persistence context associates an *entity key*—mapped entity identity plus primary key—with the managed instance. It also tracks an `EntityEntry` with state such as the loaded version and, for the ordinary mutable mapping shown here, the loaded values used for change detection. If the same invoice is looked up again in that context, Hibernate can return the same Java instance. A different request uses a different context and can load a different instance for the same row.

During flush, Hibernate’s *dirty checking* determines which managed values have changed. It schedules the work in its `ActionQueue`, which holds pending entity and collection actions, and executes the update through JDBC. The useful part of the resulting SQL is the old version in the `WHERE` clause and the new version in the `SET` clause. With the values from this example substituted, it looks like this; the actual statement uses bind parameters and may use a different column order:

```sql
update invoice
set reference = 'PO-483', version = 8
where id = 42 and version = 7;
```

If Leo committed before the save transaction loaded the invoice, the Java check fails and no update is attempted. If Leo commits after that load but before Maya’s update wins, PostgreSQL’s normal `READ COMMITTED` behavior is to wait if needed for a concurrent updater and recheck the predicate against the new row version. The old version no longer matches. Hibernate sees zero updated rows where it expected one and reports an optimistic locking failure. The transaction rolls back; the conflict handler runs after the service call has failed. Other isolation levels can report a concurrent-write failure differently.

At completion, `JpaTransactionManager` unbinds and closes the manager it opened for the transaction. A reference to the `Invoice` object would now be detached. Hibernate does not move it into the next transaction, and an unfetched lazy association—a relationship loaded only when needed—cannot initialize through that closed context. The snapshot avoids both issues because it contains plain values copied while the entity was managed.

### See It Yourself

Temporarily add these logger levels to `application.yml` in a local environment. SQL bind logging can reveal business data, so leave it off in normal production operation.

```yaml
logging:
  level:
    org.springframework.orm.jpa.JpaTransactionManager: DEBUG
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Start with invoice `42` and note the version from the `GET`. If it is `7`, send these requests in order. Leo’s write should succeed; Maya’s should return `409` without issuing an invoice update. Use the version your fixture returns if it differs.

```bash
curl -i http://localhost:8080/invoices/42/reference

curl -i -X PUT http://localhost:8080/invoices/42/reference \
  -H 'Content-Type: application/json' \
  -d '{"expectedVersion":7,"reference":"PO-482"}'

curl -i -X PUT http://localhost:8080/invoices/42/reference \
  -H 'Content-Type: application/json' \
  -d '{"expectedVersion":7,"reference":"PO-483"}'
```

To see the SQL-side race instead, set a breakpoint at `entities.flush()` that suspends only the current thread and triggers only for Maya’s request, for example by matching her replacement reference. Pause Maya’s request there after its Java version check, let Leo’s update commit, then resume Maya. This time Maya’s update reaches PostgreSQL and the old version fails to match. Reset the fixture, or use the current version for both requests and give each writer a replacement different from the currently stored reference. In an integration test, coordinate two independent transactions and wait for the winning commit explicitly rather than timing the race with sleeps.

**Key points**
- Spring starts and ends the service transaction; Hibernate tracks entities and writes their changes.
- The persistence context tracks identity and loaded state within one unit of work.
- A stale draft can be rejected after the read without issuing an `UPDATE`; a concurrent write can cause an optimistic locking failure during flush.
- Flush is not commit, and the client receives success only after commit.

## Handle Conflicts Without Losing Work

The easiest bug to ship is to load the current invoice and assume that `@Version` is enough. Here is the wrong version of the write service. It uses a managed entity and gets versioned SQL, but it has discarded the only evidence of what the caller actually saw.

```java
package com.example.invoice;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class UncheckedInvoiceEdits {
    private final EntityManager entities;

    public UncheckedInvoiceEdits(EntityManager entities) {
        this.entities = entities;
    }

    @Transactional
    public void replace(long id, String reference) {
        Invoice invoice = entities.find(Invoice.class, id);
        if (invoice == null) {
            throw new InvoiceEdits.MissingInvoice(id);
        }
        invoice.changeReference(reference); // Wrong: checks no version from the form.
    }
}
```

If Leo already committed version `8`, this method loads version `8` and writes version `9`. Hibernate has no reason to object: the row did not change between *this transaction’s* load and write. The correct `InvoiceEdits.replace` starts with the version Maya saw and rejects the request before applying her command. The distinction matters even when requests are minutes apart and never overlap at the database.

```mermaid
flowchart LR
    Save["Save conflict"] --> Keep["Keep original snapshot and draft"]
    Keep --> Fetch["Fetch current snapshot"]
    Fetch --> Compare["Compare original, draft, and current"]
    Compare --> Choice{"User still wants the edit?"}
    Choice -->|Yes| Resubmit["Submit reviewed value and current version"]
    Choice -->|No| Discard["Discard draft"]
```
1. On **Save conflict**, the editor must **Keep original snapshot and draft**. The user should not have to retype the value just to find out why the save failed.
2. The editor must **Fetch current snapshot** in a new request. This reads committed state without reusing the failed transaction.
3. **Compare original, draft, and current** shows what Maya started with, what she typed, and what Leo saved. It gives her evidence for the next decision.
4. **User still wants the edit?** asks for an explicit choice. A yes leads to **Submit reviewed value and current version**: Maya is now editing the revision she reviewed, and that save can still conflict again.
5. A no leads to **Discard draft**. Nothing from the rejected request is written.

Do not automatically reload and retry with the new version. That changes “save the edit I made against version `7`” into “overwrite whichever version wins next.” Retrying the original command with version `7` does not resolve the conflict either. An automatic retry is only sensible when the operation is explicitly safe to re-evaluate against current state, not when the missing input is a human decision.

A version detects conflicts at the granularity of the versioned entity. If a real invoice has ten editable fields, a change to one can invalidate a draft for another. That is often desirable when fields depend on each other. If unrelated edits cause frequent conflicts, consider whether they belong in separate records with separate versions. Only consider combining edits automatically if you can compare the original, submitted, and current values and can state which combinations preserve your business rules. A generic field-by-field merge cannot make that decision for you.

Under load, optimistic locking avoids holding a row lock during think time, but it does not eliminate database contention. Concurrent updates to a popular invoice can still queue for its row lock and consume worker and connection capacity while waiting. Track conflict rates separately from server errors, and investigate which operations compete on the same rows. Increasing the connection pool cannot make a single row accept several writes at once.

Also check the paths that bypass ordinary entity updates. A direct SQL statement or bulk update that changes the reference but leaves the version untouched can make a stale snapshot look current. All writers need to honor the same version contract. For example, an administrative writer using SQL can express the same check and increment in one statement, using parameters in application code and treating zero affected rows as failure:

```sql
update invoice
set reference = 'PO-484', version = version + 1
where id = 42 and version = 8;
```

A conflict is not the same as an unknown outcome. If the database commits but the connection to the browser drops before it receives the response, repeating the command with the old version may yield `409` even though the first write succeeded. Reloading helps with a reference edit. When the operation also charges money or sends a message, it may need a durable command identifier so a repeat request can return the first outcome rather than repeat the side effect.

**Key points**
- Keep the user’s draft and show what changed before asking them to retry.
- Never fetch a newer version just to make a stale replacement succeed.
- Make every writer honor the same version contract.
- A version check detects stale data; it does not tell you whether a lost response followed a commit.

## What Long Conversations Are NOT

```mermaid
flowchart LR
    Task["Multi-request edit"] --> Lock["Keep a database lock"]
    Task --> Merge["Merge the submitted entity"]
    Task --> Draft["Carry a versioned draft"]
    Lock --> Wait["Database waits for the user"]
    Merge --> Copy["Entity state is copied"]
    Draft --> Check["Short transaction checks intent"]
```
1. **Multi-request edit** is the problem. **Keep a database lock** is one possible reaction, but **Database waits for the user** is the cost: an idle editor can block other writers.
2. Another reaction is **Merge the submitted entity**. The result, **Entity state is copied**, describes JPA’s operation, not a business decision about which fields the user intended to change.
3. **Carry a versioned draft** keeps the user’s proposed change and the revision it came from. **Short transaction checks intent** means the server verifies that revision and applies only the stated operation.

### Not One Database Transaction Across Requests

A *pessimistic lock* asks the database to block conflicting access while the transaction holds a lock. It can make sense for a short, bounded operation that must coordinate with other writers. Do not take one when displaying a form and release it only when the user clicks Save. Think time is unbounded, a browser might never call back, and a hot row can leave other requests waiting while the application burns through its connection pool.

A business reservation is different. If only one person may approve an invoice during a review window, model the reservation as durable state with an owner and an expiry. Read and update it in short transactions. That rule still works after an application restart; an open transaction tied to a connection does not.

### Not a Patch Hidden Inside `merge()`

`EntityManager.merge()` copies supported state from an entity into a managed instance and returns that managed instance. It does not make the supplied detached instance managed. With a versioned entity, merge can detect an outdated version, but that is not the same as knowing which fields an HTTP request meant to change. A partially populated object is not a safe patch format: an ordinary `null` property is not a reliable marker for “the caller did not send this field.”

```java
package com.example.invoice;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class DetachedInvoiceImporter {
    private final EntityManager entities;

    public DetachedInvoiceImporter(EntityManager entities) {
        this.entities = entities;
    }

    @Transactional
    public void importAndRevise(Invoice detached, String replacement) {
        Invoice managed = entities.merge(detached);
        managed.changeReference(replacement); // Further edits belong on the returned instance.
    }
}
```

This illustrates merge for a **trusted, existing, fully populated detached invoice** when copying its state is the intended operation. It is not the implementation of the reference endpoint. In a graph of related entities, merge can also copy state along associations configured to cascade merge. That wider write scope requires a deliberate design, not simply a convenient request-body type.

### Not a Persistence Context That Follows the Browser

Open EntityManager in View can extend a context to the end of *one* web request, not across the wait between `GET` and `PUT`. JPA also supports an *extended persistence context*, whose tracked objects can outlive a single transaction. That does not make its `EntityManager` safe to share across concurrent requests. Nor does it make stale in-memory entities current or remove the need to detect conflicts. Keeping managed objects for many open editors adds memory and lifecycle costs just when the application needs predictable behavior.

If users must resume a draft on another device or after a restart, store the draft as data. Persist the invoice ID, owner, proposed change, base version, and expiry if needed. Save the draft in its own short transaction; publishing it still checks the invoice’s current version. A durable draft changes where conversation state lives, not where the invoice transaction begins and ends.

**Key points**
- A database lock is not a reservation that should last through user think time.
- `merge()` copies state and returns a managed instance; it does not infer a patch.
- Drafts can outlive requests without keeping a persistence context alive.

## Putting It All Together

The design begins with a question for each write: must it apply to the revision the user reviewed? If yes, return that version with the read, make it explicit in the command, and keep it separate from the current entity state. The browser may hold the resulting draft for five minutes or five days. The database participates only when the application reads or writes.

```mermaid
flowchart LR
    Read["Read invoice snapshot"] --> Draft["Edit draft outside transaction"]
    Draft --> Load["Load current invoice"]
    Load --> Check{"Submitted version matches?"}
    Check -->|No| Review["Return conflict for review"]
    Check -->|Yes| Write["Apply command and flush"]
    Write --> Result{"Save transaction outcome?"}
    Result -->|Committed| Saved["Return saved snapshot"]
    Result -->|Version conflict| Review
    Result -->|Other failure| Failure["Return appropriate error"]
```
1. **Read invoice snapshot** copies the editable state and version in the read transaction. **Edit draft outside transaction** lets the user work without holding database resources.
2. On submission, **Load current invoice** starts the save work against a fresh managed instance. **Submitted version matches?** tests whether the user reviewed that revision.
3. A no leads to **Return conflict for review** without applying the command. A yes leads to **Apply command and flush**, where Hibernate checks the version in SQL if an update is needed.
4. **Save transaction outcome?** includes failures that prevent commit from being attempted, as well as failures at commit. Only after a successful commit does **Return saved snapshot** give the client the resulting version to use for a later edit.
5. On **Version conflict**, **Return conflict for review** keeps the rejected draft separate from committed data. On **Other failure**, **Return appropriate error** preserves the distinction between a stale edit and a validation, database, or infrastructure problem.

Test the contract at both boundaries. First, open two snapshots, save Leo’s replacement, then submit Maya’s original version. Assert that Maya gets `409` and a new read still shows Leo’s reference. Second, let two independent transactions load the same version before either writes. Arrange for one to commit first, then let the other flush. Assert that only the winner’s reference persists. The first test protects the application comparison; the second protects the database check.

For this invoice editor, there is no reason to store a detached entity, reserve a connection, or replay an old object graph. Carry the smallest state that explains the user’s intent: invoice `42`, the version they saw, and the reference they want. That is enough to say either “saved” or “someone changed this while you were editing” without guessing which person should win.

**Key points**
- Carry the original version from read to write as part of the command.
- Apply that command to a freshly loaded managed entity within a short transaction.
- Verify both the already-stale form and the race between two transactions.
