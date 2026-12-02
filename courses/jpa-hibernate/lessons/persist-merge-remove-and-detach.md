# persist, merge, remove, and detach

A warehouse app lets staff create draft orders, rename them, preview changes, and delete duplicates. A draft order is an entity: a Java object with a persistent identity. In this app, that identity is a UUID stored as the primary key of a PostgreSQL row.

The first rename implementation takes the Java object returned by an earlier create call. It calls `merge`, ignores the result, and renames the original object. The Java object says “North loading bay,” but the next request reads “North bay” from PostgreSQL.

The preview path has the opposite problem. It loads a draft, changes the label to “South loading bay,” and returns a preview without calling any save method. The change still reaches PostgreSQL when the transaction commits. A transaction groups database work so that it can commit or roll back as a unit.

The fix is to ask which Java object Hibernate is tracking. A persistence context is the set of entity instances and tracking information that the persistence provider manages together. `EntityManager` is the Jakarta Persistence interface you use to work with that context.

**`persist`, `merge`, `remove`, and `detach` are `EntityManager` operations that enroll a new instance, copy state into a managed instance, mark an instance for deletion, or stop tracking an instance, respectively.**

## Four Methods, Four Intentions

A draft can have an ID before it has a database row. A UUID assigned in a constructor answers “which draft is this?” It does not answer “is Hibernate tracking this object?” or “does a row with this ID exist?”

A **new** entity is an instance that has just been created and has not been made persistent. A **managed** entity is an instance tracked by the current persistence context. A **detached** entity has a persistent identity but is no longer associated with a persistence context. A **removed** entity is one that has been marked for deletion in a persistence context. The row may still exist while that deletion is pending.

**Flushing** means synchronizing pending changes to the database by executing SQL in the current transaction. A flush is not a commit. Hibernate can flush before the end of the transaction, and a later rollback can still undo the database changes.

```mermaid
flowchart TD
    Intent["Intent"]
    Persist["Persist a new draft"]
    Merge["Merge a detached draft"]
    Remove["Remove a stored draft"]
    Detach["Detach before a local edit"]
    Intent --> Persist
    Intent --> Merge
    Intent --> Remove
    Intent --> Detach
```
1. **Intent** is the operation the caller actually needs. Choose it before looking at whether the draft has an ID.
2. **Persist a new draft** puts the exact object you pass under management. You can keep using that object; `persist` returns `void`.
3. **Merge a detached draft** copies its state into a managed instance and returns that instance. If the argument was detached, the argument stays detached.
4. **Remove a stored draft** starts by finding a managed instance in the current context. `remove` marks that instance for deletion; it does not require a `DELETE` to run at that line.
5. **Detach before a local edit** stops tracking the instance you pass. Editing that object afterward does not make Hibernate issue an update for that edit.

The distinction that matters most is **same object versus same row**. Two Java objects can carry the same draft ID. If one is managed and the other is detached, changing one does not change the other. Java’s `==` compares whether two references point to the same object, so it is useful for seeing what `merge` returns.

For an ordinary edit, there is a simpler option than merging: load the draft in the write transaction and change the managed object directly. Hibernate detects changes to managed objects at flush, a process called **dirty checking**. You need `merge` when your intent is to copy entity state from another instance, not merely when you want to change a column.

**Key points**
- An assigned ID does not make an instance managed or prove that its row exists.
- `persist` manages the argument; `merge` returns the managed result.
- `remove` marks a managed entity for deletion; `detach` stops tracking the passed instance and cascades to associated entities where `DETACH` or `ALL` is configured. `OrderDraft` has no associations.
- Flushing sends SQL inside the transaction; it does not commit it.

## A Draft Order in Code

Use a Spring Boot project with `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver, `org.postgresql:postgresql`, at runtime. Put the Java files in `com.example.orders`. The mapping uses `jakarta.persistence` and two editable fields so that you can see the difference between renaming a draft and copying its full state.

```java
package com.example.orders;

import java.util.Objects;
import java.util.UUID;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "order_draft")
public class OrderDraft {

    @Id
    private UUID id;

    @Column(nullable = false, length = 120)
    private String label;

    @Column(name = "packing_note", nullable = false, length = 240)
    private String packingNote;

    protected OrderDraft() {
    }

    public OrderDraft(UUID id, String label, String packingNote) {
        this.id = Objects.requireNonNull(id);
        rename(label);
        changePackingNote(packingNote);
    }

    public UUID id() {
        return id;
    }

    public String label() {
        return label;
    }

    public String packingNote() {
        return packingNote;
    }

    public void rename(String label) {
        String value = Objects.requireNonNull(label);
        if (value.isBlank() || value.length() > 120) {
            throw new IllegalArgumentException("Label must contain 1 to 120 characters");
        }
        this.label = value;
    }

    public void changePackingNote(String packingNote) {
        this.packingNote = Objects.requireNonNull(packingNote);
    }
}
```

The `@Id` annotation is on a field, so Hibernate reads and writes mapped fields directly. It can construct a draft loaded from the database using the protected no-argument constructor. The application uses the public constructor for new drafts and supplies the UUID itself. There are no related entities in this model, so each example concerns one draft.

The application exposes a **shared entity manager proxy** as a named bean. A proxy is an object that receives a call and forwards it to another object. In this case the proxy forwards each service call to the entity manager associated with the current transaction. Injecting this proxy into a singleton service does not mean sharing a Hibernate persistence context across requests.

```java
package com.example.orders;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.orm.jpa.SharedEntityManagerCreator;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @Bean
    EntityManager orderEntityManager(EntityManagerFactory factory) {
        return SharedEntityManagerCreator.createSharedEntityManager(factory);
    }
}
```

Each public method below is a transaction entry point when another Spring bean calls it through Spring’s service proxy. In the lab, the caller has no transaction of its own and each call gets a fresh persistence context. The service returns entities on purpose so you can watch a reference cross that boundary.

```java
package com.example.orders;

import java.util.NoSuchElementException;
import java.util.UUID;

import jakarta.persistence.EntityManager;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderDraftService {

    private final EntityManager entityManager;

    public OrderDraftService(@Qualifier("orderEntityManager") EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public OrderDraft create(String label, String packingNote) {
        OrderDraft draft = new OrderDraft(UUID.randomUUID(), label, packingNote);
        entityManager.persist(draft); // The argument itself becomes managed.
        return draft;
    }

    @Transactional
    public OrderDraft mergeAndRename(OrderDraft detached, String label) {
        OrderDraft managed = entityManager.merge(detached); // Keep the result.
        managed.rename(label);
        return managed;
    }

    @Transactional
    public void delete(UUID id) {
        OrderDraft managed = entityManager.find(OrderDraft.class, id);
        if (managed != null) {
            entityManager.remove(managed); // Remove the instance this context tracks.
        }
    }

    @Transactional
    public OrderDraft previewLabel(UUID id, String label) {
        OrderDraft draft = entityManager.find(OrderDraft.class, id);
        if (draft == null) {
            throw new NoSuchElementException("No draft " + id);
        }
        entityManager.detach(draft); // Stop tracking before changing the label.
        draft.rename(label);
        return draft;
    }
}
```

```mermaid
flowchart LR
    New["New draft"]
    Managed["Managed draft"]
    Commit["Commit and close context"]
    Caller["Caller holds detached draft"]
    New --> Managed --> Commit --> Caller
```
1. **New draft** is the object constructed in `create`. It has a UUID, but Hibernate is not tracking it yet.
2. **Managed draft** is the same object after `persist`. Hibernate tracks it and schedules an insertion for this mapping.
3. **Commit and close context** happens after the service method returns to Spring’s transaction proxy. Hibernate flushes the insert before the commit, and Spring closes the transaction’s entity manager during cleanup.
4. **Caller holds detached draft** means the caller gets the same Java reference that `create` returned. The context that managed it is gone, so changing that object now does not update the row.

`delete` deliberately treats a missing draft as a no-op. That is a choice made by this service, not a requirement of `remove`. `previewLabel` makes a different choice: the caller needs a real draft to preview, so it reports an error when `find` returns `null`.

**Key points**
- Assigning a UUID and calling `persist` are separate steps.
- Pass `remove` the managed result of `find`, not an object from an earlier request.
- In this lab, the entities a service returns are detached by the time the caller receives them.

## Under the Hood

At startup, Spring Boot configures the JPA `EntityManagerFactory`. Hibernate builds the mapping information for `OrderDraft`: the entity’s identity, table, columns, and how to read and write its fields. The application creates the shared `EntityManager` proxy once. Spring also creates a transaction proxy for `OrderDraftService`. Hibernate does not load a draft or build a persistence context for the service at startup.

At run time, follow `mergeAndRename` with a detached draft returned by `create`. This is a new transaction, the row exists, the context starts empty, and no second-level cache is configured to supply the row. The new label differs from the stored label.

```mermaid
sequenceDiagram
    participant C as Caller
    participant T as Spring
    participant S as Service
    participant H as Hibernate
    participant P as PostgreSQL
    C->>T: Call mergeAndRename
    T->>H: Open context and begin
    T->>S: Run service method
    S->>H: Merge detached draft
    H->>P: Select draft by ID
    P-->>H: Return row
    H-->>S: Return managed draft
    S->>S: Rename managed draft
    S-->>T: Return draft reference
    T->>H: Commit transaction
    H->>P: Flush update
    H->>P: Commit database transaction
    H-->>T: Commit completes
    T->>H: Close the transaction's entity manager
    T-->>C: Return detached draft
```
1. **Caller → Spring:** The caller invokes `mergeAndRename` on the Spring-managed service proxy. Spring sees that this invocation requires a transaction.
2. **Spring → Hibernate:** Spring opens a transaction-specific entity manager and begins a transaction. Its persistence context is where this call’s managed objects will live.
3. **Spring → Service:** Spring runs the method body only after the transaction is active.
4. **Service → Hibernate:** The shared entity manager proxy forwards `merge` to the entity manager for this transaction. The argument is the caller’s detached draft.
5. **Hibernate → PostgreSQL:** Hibernate has no managed draft for that identity in the fresh context, so it selects the row by ID in this example.
6. **PostgreSQL → Hibernate:** PostgreSQL returns the stored column values. Hibernate has the state it needs to manage the draft and compare later changes.
7. **Hibernate → Service:** Hibernate copies the detached state into the managed draft and returns that object. It does not enroll the original reference.
8. **Service → Service:** The service calls `rename` on the managed draft. The Java field changes; `rename` itself does not execute SQL.
9. **Service → Spring:** The method returns the reference to the transaction proxy. The caller has not received it yet.
10. **Spring → Hibernate:** Spring asks the JPA transaction to commit.
11. **Hibernate → PostgreSQL:** Hibernate flushes, detects the changed label, and executes the update inside the still-open transaction.
12. **Hibernate → PostgreSQL:** Hibernate commits the database transaction after the flush succeeds.
13. **Hibernate → Spring:** Commit completes. Spring can now clean up the thread’s transaction resources and close the entity manager it opened.
14. **Spring → Caller:** The caller receives the returned draft. Closing the context has detached it; it is still a different Java object from the original argument.

### How the service reaches the right context

Spring’s `TransactionInterceptor` wraps the service invocation. For this new transaction, `JpaTransactionManager` opens an entity manager from the factory and binds an `EntityManagerHolder` to the current thread through `TransactionSynchronizationManager`. The holder is stored as a transaction resource keyed by the entity manager factory.

The proxy created by `SharedEntityManagerCreator` uses Spring’s `EntityManagerFactoryUtils` to resolve the entity manager for that factory on the calling thread. Two requests on different threads can use the same service and the same injected proxy without using the same underlying entity manager. The persistence context is not thread-safe, and starting work on another thread does not carry this thread-bound transaction along with it.

### What Hibernate tracks and what each call changes

Hibernate’s `SessionImpl` is the implementation handling the actual entity manager calls in this example. Its `StatefulPersistenceContext` indexes entities by `EntityKey`, which identifies a persistent entity within the session. An `EntityEntry` holds tracking information such as status and, for a normally loaded writable draft, the loaded field values. The identity index lets Hibernate reuse the managed instance for an ID rather than tracking two independent writable copies of the same row.

For `persist`, `SessionImpl` dispatches a persist event handled by `DefaultPersistEventListener`. With the assigned UUID in this lesson, Hibernate can register the same new `OrderDraft` and queue an `EntityInsertAction` in the session’s `ActionQueue`. There is no need to insert immediately to obtain a database-generated ID. Other identifier mappings can change the timing, so this example does not make `persist` a promise about when SQL runs.

For `merge`, `DefaultMergeEventListener` handles the merge event and resolves the managed target. If the context already holds the draft, Hibernate can use that instance. In the sequence above it loads the row and copies state into the managed target. The original and target have the same persistent identity, but only the target has tracking information in this context. That is why a rename on the original does not reach the dirty check.

For `remove`, `DefaultDeleteEventListener` handles the delete event. In the lab’s `find`-then-`remove` path, Hibernate marks the managed draft for deletion and queues an `EntityDeleteAction`. Keeping the delete as a queued action lets Hibernate coordinate writes during flush rather than treating the order of Java calls as the exact order of SQL statements.

For `detach`, Hibernate goes through its eviction path, handled by `DefaultEvictEventListener`. For the clean draft in `previewLabel`, this removes the draft from the context’s identity and tracking structures. The service still holds its Java reference, but the later field change is not on an instance Hibernate will inspect for updates.

### How queued work reaches PostgreSQL

`JpaTransactionManager` commits through JPA’s `EntityTransaction`. In the lab’s default configuration, Hibernate flushes as part of preparing to commit. `DefaultFlushEventListener` coordinates the flush, and `DefaultFlushEntityEventListener` handles checking individual managed entities. For the plain mutable draft in this example, Hibernate can compare current field values with the loaded state and schedule an `EntityUpdateAction` when they differ.

`ActionQueue` executes the pending writes in Hibernate’s flush order. PostgreSQL applies them inside the transaction, where constraints can reject them and locks can make them wait. An explicit `flush()` can bring that work forward. A query can also trigger a flush when it needs to see pending changes. If the flush fails, a successful return from the service method body does not turn it into a successful service call: the caller is still waiting for the transaction proxy.

### See It Yourself

Create a local login role named `orders` and an `orders` database owned by that role. Save this SQL as `draft-schema.sql` and apply it as `orders` to the empty database:

```sql
create table order_draft (
    id uuid primary key,
    label varchar(120) not null,
    packing_note varchar(240) not null
);
```

```bash
psql -h localhost -U orders -d orders -f draft-schema.sql
```

Use this `application.yml`. `validate` checks the mapping against the existing schema rather than creating tables. `open-in-view: false` keeps the examples from acquiring a request-wide persistence context if you add a servlet web starter later.

```yaml
spring:
  datasource:
    url: "${ORDERS_DB_URL:jdbc:postgresql://localhost:5432/orders}"
    username: "${ORDERS_DB_USER:orders}"
    password: "${ORDERS_DB_PASSWORD:orders}"
  jpa:
    hibernate:
      ddl-auto: validate
    open-in-view: false
logging:
  level:
    org.hibernate.SQL: DEBUG
```

Run the lab in the final section. Put a breakpoint on `managed.rename(label)` and inspect `detached == managed`, `entityManager.contains(detached)`, and `entityManager.contains(managed)`. In that order, expect `false`, `false`, and `true`. Then watch for the update after the method body returns. In `previewLabel`, inspect `entityManager.contains(draft)` before and after `detach`: it changes from `true` to `false`, and the preview produces no update.

**Key points**
- Startup builds mappings and proxies; a transaction creates the context that tracks actual draft instances.
- Spring binds the current entity manager to the transaction thread; the injected proxy resolves it per call.
- Hibernate tracks identity and loaded state separately from the queued SQL work.
- A commit can fail after the service method body returns.

## Production Pitfalls

These methods become expensive or dangerous when the object carries more state than the caller intends to change, or when you assume a Java method call is also the point at which the database accepts the write.

```java
package com.example.orders;

import java.util.NoSuchElementException;
import java.util.UUID;

import jakarta.persistence.EntityManager;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class DraftPitfallExamples {

    private final EntityManager entityManager;

    public DraftPitfallExamples(@Qualifier("orderEntityManager") EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void renameTheWrongReference(OrderDraft detached, String label) {
        entityManager.merge(detached);
        detached.rename(label); // Wrong: this reference is still detached.
    }

    @Transactional
    public void renameFromOldSnapshot(OrderDraft detached, String label) {
        detached.rename(label);
        entityManager.merge(detached); // Wrong for a label-only request: copies the note too.
    }

    @Transactional
    public void deleteTheWrongReference(OrderDraft detached) {
        entityManager.remove(detached); // Wrong: remove requires a managed draft here.
    }

    @Transactional
    public void previewAfterFlush(UUID id, String label) {
        OrderDraft managed = entityManager.find(OrderDraft.class, id);
        if (managed == null) {
            throw new NoSuchElementException("No draft " + id);
        }
        managed.rename(label);
        entityManager.flush(); // Wrong for a preview: the update has already reached PostgreSQL.
        entityManager.detach(managed);
    }
}
```

### A detached draft can carry an old packing note

Suppose an agent opens a draft whose packing note is “Use lift gate.” While that screen is open, dispatch changes the note to “Collect at dock 2” and commits. The agent only wants to rename the draft. If the app merges the old draft, the old packing note can replace the new one. This mapping has no version field to detect the stale copy.

```mermaid
flowchart TD
    Open["Agent opens draft with old note"]
    Dispatch["Dispatch commits new note"]
    Merge["Merge old draft"]
    Rename["Load current draft and rename"]
    Lost["Old note can overwrite new note"]
    Kept["New note stays untouched"]
    Open --> Dispatch
    Dispatch --> Merge
    Dispatch --> Rename
    Merge --> Lost
    Rename --> Kept
```
1. **Agent opens draft with old note.** The agent’s copy contains both a label and the packing note visible at the time.
2. **Dispatch commits new note.** The database now holds “Collect at dock 2,” but the agent’s copy still holds “Use lift gate.”
3. **Merge old draft** is the first implementation choice. Hibernate copies both fields, not just the field the agent meant to edit.
4. **Old note can overwrite new note.** If the merge commits the copied state, it can restore the old note.
5. **Load current draft and rename** is the second choice. The service takes the ID and new label, loads the current row, and changes only the label on the managed object.
6. **New note stays untouched** in this sequence because dispatch committed before that load. Loading current state is not, by itself, protection against a writer that races with the new transaction.

The two rename bugs have different fixes. If you intend to copy full state, use the reference returned by `merge` for subsequent edits. If you intend to change only a label, do not merge in the first place. For concurrent edits that must detect a stale version of what the user saw, use a version check; loading fresh data cannot tell you which version the user originally read.

### Detaching cannot undo a flush

In `previewAfterFlush`, the draft was managed when you renamed it, so `flush()` sends the update. Detaching afterward leaves that update in the transaction. If the transaction commits, the preview becomes a real rename. The lab’s correct version detaches a clean draft **before** editing it. For an ordinary preview endpoint, a separate result object with the proposed label is simpler: it never changes the entity at all.

### Errors and costs may surface later

Passing a detached draft to `remove` is invalid under the JPA contract. Expect an `IllegalArgumentException` or a failed commit, not a reliable deletion. Load by ID and remove the managed instance instead. Even a valid removal can fail at flush if another table references that draft through a foreign key, a database constraint that requires the referenced row to exist. Test the transaction boundary, not just the line that calls `remove`.

Under load, merging a long list of detached drafts can require many row lookups before the first write. It can also keep both the caller’s copies and Hibernate’s managed copies and snapshots in memory until the transaction ends. A long flush can wait on locks and hold a database connection while other requests are waiting for one. Prefer small transactions that express the intended edits, and measure the SQL before choosing full-state merge for bulk work.

**Key points**
- Keeping the merge result fixes the reference bug; it does not make merge a label-only edit.
- Detach before editing a clean entity for a preview, not after its changes have flushed.
- Count merge lookups and account for failures at flush or commit, not just at the API call.

## What Entity State Operations Are NOT

```mermaid
flowchart LR
    Java["Java objects and tracking"]
    SQL["SQL inside a transaction"]
    Result["Commit or rollback"]
    Java --> SQL --> Result
```
1. **Java objects and tracking** is where the four methods act first. Their input is an entity instance, not an SQL statement.
2. **SQL inside a transaction** is where PostgreSQL handles the writes Hibernate issues. Flush takes relevant tracked changes and queued work across this boundary.
3. **Commit or rollback** determines the database outcome. Neither a changed Java field nor successfully executed SQL proves that the transaction committed.

### Not a database upsert

An upsert is an insert that takes a defined alternative action when it conflicts with an existing row. `merge` is not a database upsert. It resolves a managed instance and copies entity state; it can involve a lookup and, for a new entity, can lead to an insert. An assigned UUID does not tell `merge` whether the absence of a row means “create a draft” or “someone deleted the draft.” If the business rule is “rename only if it exists,” load by ID and handle the missing case explicitly.

### Not commands addressed to every object with the same ID

`detach` stops tracking an instance in a particular persistence context. It does not change another context on a different request, and it does not clear or restore the fields of the object you hold. Likewise, `merge` does not replace the caller’s reference. This is why passing IDs and explicit changes between services often makes ownership clearer than passing entity objects.

### Not transaction controls

`persist` and `remove` do not commit. `detach` does not roll back. A rollback can undo SQL from a flush, but it does not rewind your Java field assignments. If a rename transaction fails, its Java object may still say “North loading bay.” Read the draft again in a new transaction if you need to know what actually committed.

**Key points**
- `merge` copies entity state; it is not an atomic insert-or-update statement.
- Tracking belongs to a persistence context, not to all Java objects with the same ID.
- Commit and rollback govern database changes, not the contents of Java objects.

## Putting It All Together

The warehouse’s normal rename endpoint should take a draft ID and a new label. It does not need a detached entity. The service loads the current draft, applies the one allowed edit, and returns a value-only result. Here the result is a Java record containing the ID, label, and packing note, not an entity reference.

```java
package com.example.orders;

import java.util.NoSuchElementException;
import java.util.UUID;

import jakarta.persistence.EntityManager;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class DraftLabelEditor {

    private final EntityManager entityManager;

    public DraftLabelEditor(@Qualifier("orderEntityManager") EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public DraftView rename(UUID id, String label) {
        OrderDraft draft = entityManager.find(OrderDraft.class, id);
        if (draft == null) {
            throw new NoSuchElementException("No draft " + id);
        }
        draft.rename(label); // Dirty checking handles the managed draft.
        return new DraftView(draft.id(), draft.label(), draft.packingNote());
    }

    public record DraftView(UUID id, String label, String packingNote) {
    }
}
```

```mermaid
flowchart LR
    Input["Draft ID and new label"]
    Load["Load current draft"]
    Missing["Report missing draft"]
    Change["Rename managed draft"]
    View["Commit and return draft view"]
    Input --> Load
    Load --> Missing
    Load --> Change --> View
```
1. **Draft ID and new label** are the complete request. There is no packing note from an older copy to interpret.
2. **Load current draft** finds the entity in the write transaction. If found, the instance is managed.
3. **Report missing draft** is the branch taken when `find` returns `null`. The service throws instead of creating a new row.
4. **Rename managed draft** is the branch taken when the row exists. The method changes the label and builds the value-only result.
5. **Commit and return draft view** means Hibernate flushes the change and Spring commits before the caller receives the record. If commit fails, the caller gets the error, not a successful view.

To run the whole sequence, add this profile-gated runner. A Spring profile is a named switch for enabling beans; this runner is not loaded unless you turn on `draft-lab`.

```java
package com.example.orders;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

@Component
@Profile("draft-lab")
public class DraftLab implements ApplicationRunner {

    private final OrderDraftService drafts;
    private final DraftLabelEditor editor;

    public DraftLab(OrderDraftService drafts, DraftLabelEditor editor) {
        this.drafts = drafts;
        this.editor = editor;
    }

    @Override
    public void run(ApplicationArguments arguments) {
        OrderDraft original = drafts.create("North bay", "Use lift gate");
        OrderDraft merged = drafts.mergeAndRename(original, "North loading bay");
        OrderDraft preview = drafts.previewLabel(merged.id(), "South loading bay");

        System.out.printf("Same reference: %s%n", original == merged);
        System.out.printf("Original label: %s%n", original.label());
        System.out.printf("Merged label: %s%n", merged.label());
        System.out.printf("Preview label: %s%n", preview.label());

        DraftLabelEditor.DraftView edited = editor.rename(merged.id(), "Bay 4");
        System.out.printf("Committed label: %s%n", edited.label());
        drafts.delete(merged.id());
    }
}
```

In a Maven project with the Spring Boot Maven plugin configured, run:

```bash
mvn spring-boot:run -Dspring-boot.run.profiles=draft-lab
```

The original reference keeps “North bay.” The merged reference holds “North loading bay” and is a different object. The preview holds “South loading bay,” but its service call logs no update. The editor then commits “Bay 4,” and the final call loads and removes the lab’s draft. Each call crosses the service proxy separately so you can see which context owns which object.

**Key points**
- Create with `persist`; copy detached entity state with `merge` only when you mean to copy it.
- For a targeted edit, load the current entity and change the managed instance directly.
- For deletion, load and `remove`; for a preview, use a separate value or detach a clean instance before editing.
