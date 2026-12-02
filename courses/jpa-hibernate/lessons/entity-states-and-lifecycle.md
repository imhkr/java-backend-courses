# Entity States and Lifecycle

Maya owns the payroll service. One Monday she opens a pull request that loads four hundred employees in a loop, raises each salary, and never calls `save()`. The reviewer marks it as a bug. She adds `repository.save(employee)` to every iteration; the job still works, just slower, because the update was already happening. The `save()` calls were noise.

Two weeks later the same service starts rejecting an import job with `detached entity passed to persist`. The handler now loads existing employees in one transaction, keeps the instances after their entity manager closes, and passes them to `persist()` in a new context. The instances are detached, not new.

Both incidents have one cause. Maya is reasoning in method calls, and JPA reasons in object membership. `save()` does not guarantee an immediate database write. Spring Data JPA calls `persist()` when its metadata says the instance is new and calls `merge()` otherwise. Ordinary changes to a managed employee are synchronized at flush without `save()`; a detached employee's changes are not tracked unless applied to a managed instance.

So before `flush`, `merge`, dirty checking, or the first-level cache make sense, you need the four names JPA gives to that "where": new, managed, detached, and removed. They are the vocabulary every later chapter assumes. Once you can name the state of an object at any line, the behaviour of the framework stops being surprising and becomes predictable.

**An entity can be new (not yet made persistent), managed (tracked by the context), removed (marked for deletion in the context), or detached (has a persistent identity but is no longer managed).**

## The Four States of an Entity

Start with two definitions. An **entity** is a class mapped with `@Entity` whose instances have an identity (a primary key) and a lifetime longer than the JVM object that represents them. A **persistence context** tracks entities and their lifecycle state. Its identity map, also called the first-level cache, keeps one instance per persistent identity. Hibernate associates a context with a `Session`, its implementation of `EntityManager`. The context is not global and need not end with a transaction: an application-managed entity manager can remain open across transactions.

A **new** instance has not been made persistent and is not managed, even if it already has an application-assigned identifier. A **managed** instance has a persistent identity and is tracked by the context. A **detached** instance has a persistent identity but is no longer managed. A **removed** instance is associated with the context and marked for deletion; it is no longer considered managed by `contains()`.

Ordinary scalar changes are automatically tracked on writable managed entities. `merge()` copies state from a new or detached instance into a managed target; for an already managed argument it returns that same instance, while still applying merge cascades. JPA `remove()` marks a managed instance for deletion, ignores a new or already removed instance itself (though remove can cascade), and rejects a detached instance. With default Hibernate settings, an uninitialized lazy proxy or collection needs an open session to load; already initialized data can be read after detachment.

```mermaid
stateDiagram-v2
    [*] --> New
    New --> Managed: persist or save on the persist path
    Managed --> Managed: flush synchronizes pending work
    Managed --> Detached: detach, clear, or context closes
    Managed --> Removed: remove
    Removed --> Managed: persist before deletion executes
    Detached --> Detached: merge leaves the source detached
    Removed --> NoLongerTracked: flush executes the pending DELETE
```
For a new or detached source, `merge()` returns a separate managed target; it does not transition the source to managed. A database rollback can still undo a flushed delete.

1. `[*] --> New`: you call `new Employee("Ada", 90000)`. The object exists on the heap with `id == null`; no session knows about it. No row exists yet.
2. `New --> Managed`: `persist()` makes the supplied instance managed, using its assigned identity or generating one according to the mapping. Spring Data's `save()` does the same when it chooses the persist path; on the merge path, use the returned managed instance.
3. `Managed --> Managed`: at flush, Hibernate checks writable managed entities that may need dirty checking. It normally compares mapped values with the loaded state, but can use enhanced dirty tracking. A change that requires an update is synchronized without a call to `save()`.
4. `Managed --> Detached`: `detach()`, `clear()`, or closing the context ends tracking. A commit also ends tracking if it ends the context's lifetime. Detaching does not itself delete a row or reset the identifier.
5. `Detached --> Detached`: `merge()` resolves a managed target, reusing an instance already in the context when available. On success, it copies mergeable state and returns the target. The argument stays detached.
6. `Managed --> Removed`: `remove()` marks the entry for deletion. JPA rejects `remove()` on a detached instance, but the import failed because it passed a detached instance to `persist()`. Calling `persist()` on a still-removed instance makes it managed again and cancels the pending deletion.
7. `Removed --> NoLongerTracked`: at flush the `DELETE` runs. After that the object has no context entry and behaves like a detached object with a dead identity.

Entity lifecycle state is not a Boolean property of the mapped object. Hibernate uses per-instance bookkeeping and entry status in the persistence context to determine whether the instance is managed.

| State | Tracked by this context? | What the state tells you about SQL | Reached by |
| --- | --- | --- | --- |
| New | No | Construction does not schedule SQL | Creating an entity instance |
| Managed | Yes | An insert may be pending or already executed; an update may be needed at flush | `persist()`, a successful `find()`, or the result of `merge()` |
| Detached | No | Changing this instance does not schedule SQL; its row may or may not exist | `detach()`, `clear()`, or the context ending |
| Removed | Until deletion is executed | A pending delete is synchronized at flush unless canceled | `remove()` on a managed instance |

**Key points**

- States are properties of the object-context pair, not of the Java object alone.
- Managed means tracked. Ordinary dirty updates are synchronized at flush, but operations such as `persist()` with identity generation can execute SQL earlier.
- The same object can be managed in one transaction and detached in the next.

## Watching the States in Code

The entity below is deliberately plain. The protected no-argument constructor exists because Hibernate instantiates entities reflectively when it reads a row; the public constructor is for your code.

```java
package com.example.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "employees")
public class Employee {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(nullable = false)
    private String name;

    private int salary;

    protected Employee() {
    }

    public Employee(String name, int salary) {
        this.name = name;
        this.salary = salary;
    }

    public Long getId() {
        return id;
    }

    public String getName() {
        return name;
    }

    public void setName(String name) {
        this.name = name;
    }

    public int getSalary() {
        return salary;
    }

    public void setSalary(int salary) {
        this.salary = salary;
    }
}
```

With Spring Data JPA, the repository is a one-line interface; `save` is implemented by `SimpleJpaRepository`.

```java
package com.example.persistence;

import org.springframework.data.jpa.repository.JpaRepository;

public interface EmployeeRepository extends JpaRepository<Employee, Long> {
}
```

The demo walks an object through three states—new, managed, and detached—with a raw `EntityManager`. `contains()` checks whether the exact instance is managed by this entity manager. It also returns `false` for an instance marked removed, even before its delete executes.

```java
package com.example.persistence;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;
import jakarta.persistence.EntityTransaction;

public class EmployeeLifecycleDemo {

    private final EntityManagerFactory entityManagerFactory;

    public EmployeeLifecycleDemo(EntityManagerFactory entityManagerFactory) {
        this.entityManagerFactory = entityManagerFactory;
    }

    public void walkThroughStates() {
        EntityManager em = entityManagerFactory.createEntityManager();
        EntityTransaction tx = em.getTransaction();
        try {
            tx.begin();

            Employee employee = new Employee("Ada", 90000);      // new
            System.out.println("new: " + em.contains(employee));  // false
            em.persist(employee);                                  // managed
            System.out.println("managed: " + em.contains(employee)); // true

            employee.setSalary(98000);   // no call to save, still tracked
            em.flush();                  // UPDATE employees set salary = 98000 ...

            em.detach(employee);         // detached, entry removed
            System.out.println("detached: " + em.contains(employee)); // false
            employee.setSalary(120000);  // lost, nobody is watching

            tx.commit();
        } finally {
            if (tx.isActive()) {
                tx.rollback();
            }
            em.close();
        }
    }
}
```

```mermaid
sequenceDiagram
    participant D as Demo
    participant E as EntityManager
    participant T as EntityTransaction
    participant DB as Database
    D->>T: begin
    D->>E: persist employee
    E->>DB: INSERT to obtain the identity id
    DB-->>E: generated id
    E-->>D: persist completes, employee is managed
    D->>D: setSalary 98000
    D->>E: flush
    E->>DB: UPDATE employee with salary 98000
    D->>E: detach employee
    E-->>D: detach completes, employee is no longer tracked
    D->>D: setSalary 120000 on detached employee
    D->>T: commit
    T->>DB: COMMIT, no additional employee UPDATE
    T-->>D: commit completes
    D->>E: close
```

1. After beginning the resource-local transaction, `Demo` calls `persist(employee)` on the `EntityManager`. The identity column produces the key when the row is inserted.
2. In this active transaction, Hibernate executes the `INSERT` during `persist()`, before the demo's explicit flush. This does not mean every persist call performs an immediate insert or that other generators never execute SQL at persist time.
3. The `Database` returns a generated key, which Hibernate sets on the employee's mapped `id` field.
4. `EntityManager` returns; the employee is now managed. `contains` returns `true`.
5. `Demo` calls `setSalary(98000)` on the object itself. Hibernate sees nothing at this point; there is no call into the session.
6. `Demo` calls `flush`. Hibernate compares the object's fields with the snapshot it stored when the object became managed, sees the salary changed, and emits `UPDATE`.
7. `EntityManager` executes that `UPDATE` against the `Database` with salary `98000`.
8. `Demo` calls `detach(employee)`. The context entry is removed, so the object becomes detached while its row still exists.
9. `Demo` mutates the detached object to `120000`. The change lives only in heap memory.
10. `Demo` calls `commit`. The transaction commits with no further work for this object, so `120000` never reaches the database.

That last step is the lesson in one line: after `detach`, a setter is just a setter.

**Key points**

- `EntityManager.contains` reports managed-or-not and needs no SQL.
- In this active transaction, `persist()` inserts to obtain the identity ID, so the later salary change requires a separate update at flush.
- Setters on a detached object write nothing; the transaction boundary is the real save button.

## Under the Hood

### Startup: metadata, not sessions

When Spring Boot creates the `EntityManagerFactory`, Hibernate builds its `SessionFactory` from the persistence unit's mappings, creates entity persisters, and sets up identifier generators. It can prepare static mutation operations, but some SQL is generated at run time, for example with dynamic updates. Bootstrap can connect to the database to read JDBC metadata or validate or manage the schema; factory creation does not imply that an application transaction has begun. `JpaTransactionManager` normally obtains or reuses an entity manager, binds it to the thread for transactional access, and closes it at completion if the manager itself opened it. Application-managed and open-in-view sessions may have different lifetimes.

A `SessionImpl` creates a `StatefulPersistenceContext`, which holds identity and entity-entry bookkeeping. The session separately owns an `ActionQueue` for pending database actions. Not all actions wait for a flush, as the immediate identity insert illustrates. The session and its context are not thread-safe, but the context's lifetime is not necessarily limited to one transaction.

### What persist actually does

```mermaid
sequenceDiagram
    participant A as App
    participant S as SessionImpl
    participant L as PersistListener
    participant P as PersistenceContext
    participant DB as Database
    A->>S: persist employee
    S->>L: onPersist event
    L->>P: getEntry employee
    P-->>L: null, so check transient versus detached
    alt identity generator
        L->>L: cascade PERSIST to non-collection associations
        L->>DB: INSERT now for the id
        DB-->>L: generated key
    else sequence generator
        L->>DB: nextval from the sequence
        L->>L: cascade PERSIST to non-collection associations
        L->>S: queue an EntityInsertAction
    end
    L->>P: add EntityEntry and snapshot
    L->>L: cascade PERSIST to collections
    S-->>A: void, nothing returned
```

1. `App` calls `persist` on the `SessionImpl`. The session wraps the call in a `PersistEvent` carrying the entity and the session, and asks its listener registry for the persist listeners.
2. `PersistListener`, the default implementation `DefaultPersistEventListener`, receives the event. Its first job is to classify the object.
3. It asks the `PersistenceContext` for the object's `EntityEntry`.
4. `getEntry()` returns the entry for the exact instance in this context, or `null`. When there is no entry, Hibernate uses its transient-state checks to distinguish new from detached; it does not retrieve an entry from another session. Persisting an already managed instance does not reinsert it, but can still cascade. Persisting a detached instance is rejected.
5. `PersistListener` cascades the PERSIST operation to associations that declare `cascade = PERSIST` or `ALL`, so children are classified the same way. Non-collection associations such as `@ManyToOne` are cascaded before the insert action; collections are cascaded after it.
6. In the demo's active transaction, the save path submits an `EntityIdentityInsertAction` to the action queue. The action executes the insert immediately and obtains the generated key. The insert has reached the database within the current transaction; it has not committed.
7. In the sequence branch, the generator supplies the key before insertion, either from its allocated range or by obtaining a new sequence value. Hibernate queues an `EntityInsertAction` for later execution rather than inserting to obtain the key.
8. The insert-action path completes managed-entity bookkeeping using the insert state, identifier, and version, if mapped. This is not the first registration: the `SAVING` entry was established before the action. Hibernate can use the recorded state for later snapshot-based dirty checking.
9. `SessionImpl` returns. `persist` has no return value, because nothing new was created; the object you passed is the managed one.

### Flush, dirty checking, and commit

`DefaultFlushEventListener` coordinates flush preparation and action execution. Hibernate orders queued work by action category: orphan-removal actions can precede entity inserts; entity updates follow inserts; collection work precedes ordinary entity deletes. This ordering describes queued work, not an identity insert that already executed. For entities that need dirty checking, `DefaultFlushEntityEventListener` normally uses mapped types to compare current values with the loaded state, but Hibernate can use enhanced dirty tracking instead. If an update is needed, it schedules an `EntityUpdateAction`. For a normal static update of a single-table entity like `Employee`, the SQL can include unchanged updatable columns. After a successful update, Hibernate updates the loaded-state bookkeeping as appropriate.

An explicit `flush()` synchronizes a context joined to an active transaction. With the normal `AUTO` mode, Hibernate also flushes at commit and can flush before a JPQL query that overlaps pending changes. Setters and the passage of time do not trigger flush. If an entity update expected to affect a row affects none, Hibernate can report a stale-state failure; JPA may expose it as an `OptimisticLockException`, and Spring may translate it further. A missing row or a version mismatch can cause the failure.

In the usual writable resource-local transaction with automatic flushing, Hibernate flushes pending changes before JDBC commit. `JpaTransactionManager` then closes the entity manager if it opened it for that transaction. Closing ends tracking; an application-managed or open-in-view entity manager can remain open after commit, so commit alone is not a universal detach operation.

### merge and remove

`merge()` does not attach its argument. `DefaultMergeEventListener` classifies the source. For a new source it creates a managed copy and makes it persistent; insertion timing depends on the generator and flush. For a detached source it resolves a managed target by ID, reusing one already in the context if available. It copies mergeable state, excluding unfetched lazy fields, and returns the target. `MERGE` and `ALL` associations can cascade merge and incur additional reads. If the row is missing and Hibernate can determine that the source is detached, for example from a generated identifier or a non-primitive version, it reports a stale/optimistic-lock failure rather than silently reinserting. Mappings for which a new instance cannot be distinguished from a detached one can still take the insert path.

JPA `remove()` marks a managed entity as removed and schedules its deletion to be synchronized at flush. It rejects detached instances; it ignores a new or already removed instance itself, though removal can cascade. `DefaultDeleteEventListener` does not classify detachment from a non-null ID alone, and native Hibernate behavior outside JPA's rules should not be inferred from those rules.

### See It Yourself

Turn on the statements and their parameters in `application.yml`, and disable open-session-in-view so the transaction boundary is honest:

```yaml
spring:
  jpa:
    open-in-view: false
    properties:
      hibernate:
        generate_statistics: true
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Set breakpoints in `DefaultPersistEventListener.onPersist` and `DefaultFlushEntityEventListener.onFlushEntity` to inspect persist event handling and flush-time entity processing, including the `EntityEntry` and its loaded state. The latter hook can run even when a full dirty comparison is unnecessary. Without a debugger, call `em.contains(employee)` at each state transition. `entityManagerFactory.unwrap(SessionFactory.class).getStatistics()` exposes factory-wide entity insert and update counts, not per-session SQL statement counts. To verify which statements a particular request issued, inspect its SQL trace; a session summary depends on session metrics logging configuration.

**Key points**

- `persist()` classifies the object. For a new entity in the demo's active transaction, identity generation inserts to obtain the key, while sequence generation can queue the insert.
- Snapshot-based dirty checking normally compares current values with the loaded state; enhanced tracking can supply change information instead.
- `merge()` returns a managed target. It can reuse one already in the context without loading the row.

## Production Concerns and Pitfalls

The persistence context does not automatically evict managed entities just because a query returned another page. Loading a million distinct writable entities into one context without detaching or clearing can retain those instances, their entries, and their snapshots for the life of that context. Batch jobs can call `flush()` and `clear()` after each bounded chunk, or use a `StatelessSession`, which has no long-lived first-level cache, automatic dirty checking, or lifecycle cascades. The trade-off is that nothing is tracked, so you must call `insert`, `update`, or `delete` explicitly.

With `GenerationType.IDENTITY`, Hibernate cannot batch inserts over JDBC, because it needs each key before it can continue. If insert throughput matters, use a sequence generator with an allocation size, or let Hibernate use pooled sequences.

Merging detached entities can require reads to resolve managed targets and associations, but there is no fixed number of selects per entity. Loading by ID and changing only the intended fields inside the transaction avoids a merge and its state copy; the lookup may reuse an instance already in the context.

```mermaid
flowchart TD
    A["Which instance are you working with?"] -->|"existing identity, detached source"| B["Inside a write transaction, load by ID and change only intended fields"]
    A -->|"already managed"| G["Mutate the managed instance"]
    A -->|"new"| C["persist, or call save and use its result"]
    B --> D["Hibernate tracks changes on the managed instance"]
    G --> D
    D --> E["Flush synchronizes pending updates"]
    C --> F["Insert at flush or earlier, depending on ID generation"]
    E --> H["Commit makes writes durable"]
    F --> H
```

1. Determine whether the instance is new, already managed here, or detached. A detached snapshot can contain stale values, and merging it blindly can overwrite newer data.
2. For an update from a detached snapshot, use `findById()` in a writable transaction and apply only the intended changes to the managed result, if present. The lookup need not issue SQL if the instance is already tracked.
3. For a new instance, use `persist()`, or use the result of Spring Data's `save()`.
4. Hibernate tracks changes to the managed instance. If it is already managed, no repository save is needed.
5. A flush synchronizes pending changes. An identity insert can already have executed during `persist()`; other pending work may also flush before commit.
6. Commit makes the writes durable. A no-op edit need not produce an `UPDATE`, and the update path can require a lookup but does not add a merge.

A common bug is ignoring the result of `merge()` on a detached object. The result is a different, managed instance; Hibernate does not start tracking the detached original. If the argument is already managed by this context, `merge()` returns the argument itself.

```java
package com.example.persistence;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class EmployeeUpdaterIgnoringResult {

    private final EmployeeRepository repository;

    public EmployeeUpdaterIgnoringResult(EmployeeRepository repository) {
        this.repository = repository;
    }

    @Transactional
    public Employee raise(Employee detached, int amount) {
        detached.setSalary(detached.getSalary() + amount);
        repository.save(detached);   // merge copies into a different instance
        detached.setSalary(0);       // written to the detached original, ignored
        return detached;             // still detached once the transaction ends
    }
}
```

The fix is to work with the returned instance, or better, to load and mutate:

```java
package com.example.persistence;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class EmployeeUpdaterReturningCopy {

    private final EmployeeRepository repository;

    public EmployeeUpdaterReturningCopy(EmployeeRepository repository) {
        this.repository = repository;
    }

    @Transactional
    public Employee raise(Long id, int amount) {
        Employee employee = repository.findById(id).orElseThrow(); // managed
        employee.setSalary(employee.getSalary() + amount);         // tracked
        return employee;                                           // detached when its context closes
    }
}
```

Two more traps. Open-in-view can keep the context open during view rendering after the service transaction has committed. A setter at that point does not by itself write or commit an update. The change could be flushed if a later writable transaction uses and flushes that same context. With Spring's Hibernate integration, starting a read-only transaction normally sets Hibernate's flush mode to `MANUAL`, suppressing automatic flush. `@Transactional(readOnly = true)` is a hint, not a universal write guard. If the PostgreSQL connection is actually in a read-only transaction, PostgreSQL rejects writes to ordinary tables. Use a writable transaction for intentional changes.

When Spring opens an entity manager for a service transaction and closes it at completion, returned entities become detached. A service can instead join an outer transaction, and open-in-view can keep the context alive after commit. A transactional test can hide a production failure if it keeps the context open while the test accesses an uninitialized lazy association or calls `remove()` on an instance that would be detached in production.

**Key points**

- The context grows with every loaded entity; clear it in batches or use a stateless session.
- Identity IDs prevent JDBC batching of those entity inserts; sequence IDs make batching possible when it is configured.
- Merging a detached instance may require reads and returns a different, managed instance. Prefer loading and mutating when applying a targeted edit.

## What Entity States Are NOT

### Not a Field Stored on the Entity

Managed status is not a field on the entity. Hibernate tracks the exact instance and its entry status, not application-defined `equals()` results. The identity map keeps one instance per persistent identity in the context, so two objects with the same persistent identity can be in different states.

### Not Proof That the Row Exists

Constructing an entity does not insert a row, and an assigned ID can match an existing row. In the active demo transaction, the identity insert runs before explicit flush, but it is uncommitted. A removed instance represents pending deletion, not proof that the row still exists, and a detached instance can carry an ID whose row was deleted elsewhere. Lifecycle state describes tracking, not the database's current contents.

### Not the Same as Dirty Checking

At flush, Hibernate checks writable managed entities that may have changed, normally using a loaded-state snapshot or enhanced dirty tracking. A managed entity can be clean. A detached source is not dirty-checked even after merge or reload; Hibernate checks the managed target or freshly loaded instance instead.

```mermaid
flowchart LR
    B["Context identity map"] -->|"locates managed instance by persistent identity"| A["Current mapped values"]
    A --> F["Snapshot-based dirty checking at flush"]
    C["EntityEntry loaded-state snapshot"] --> F
    F -->|"if an update is needed"| U["Entity update action"]
    U -->|"executes SQL in the transaction"| D["Database row"]
    U -->|"updates loaded-state bookkeeping on success"| C
```

1. The heap object holds the current mapped values.
2. The identity map locates the instance by persistent identity. Separate per-instance entry bookkeeping records its lifecycle status.
3. In ordinary snapshot-based dirty checking, the `EntityEntry`'s loaded state supplies the baseline.
4. SQL can execute before flush, and statements executed in a transaction are not made durable by flush alone.
5. Ordinary snapshot comparison does not need a fresh `SELECT` of the row. That does not mean Hibernate never reads from the database during flush.
6. If an update is necessary, Hibernate issues SQL, which can include unchanged updatable columns, and updates its loaded-state bookkeeping after success.

**Key points**

- State lives in the session's bookkeeping, not in the entity.
- Tracking and database contents can disagree at any moment.
- Dirty checking detects local changes for flush, normally by snapshot comparison or with help from enhanced tracking. It is not an entity state.

## Putting It All Together

A request now reads cleanly. The controller receives a `PATCH` with a new salary. The service method is `@Transactional`, so a session exists for its duration. `findById` either returns a managed instance from the context or loads one with a `SELECT` and stores an `EntityEntry` for it. The setter changes a field. Commit flushes: the snapshot differs, so one `UPDATE` is written. The session closes, the context is discarded, and the object becomes detached. The response is serialized from a DTO the service built inside the transaction, so serialization never touches the detached entity or its lazy associations.

```mermaid
sequenceDiagram
    participant C as Client
    participant W as Controller
    participant T as Spring transaction interceptor and manager
    participant S as Service
    participant R as EmployeeRepository
    participant H as EntityManager backed by Hibernate
    participant DB as Database
    C->>W: PATCH /employees/42
    W->>T: call proxied service
    T->>H: begin writable transaction
    T->>S: invoke service method body
    S->>R: findById(42)
    R->>H: find Employee 42
    H->>DB: SELECT employee on cache miss
    DB-->>H: one row
    H-->>R: managed employee
    R-->>S: Optional containing employee
    S->>S: setSalary(98000) and build response DTO
    S-->>T: return DTO from method body
    T->>H: commit through EntityTransaction
    H->>DB: UPDATE employee during flush
    H->>DB: COMMIT
    H-->>T: commit completes
    T->>H: close transaction-owned EntityManager
    T-->>W: return DTO after successful commit
    W-->>C: 200 with new salary
```

1. The controller receives the PATCH and calls the proxied service. Spring starts the write transaction.
2. The service calls `EmployeeRepository.findById(42)`, which delegates to `EntityManager.find()`.
3. In the cache-miss path shown, Hibernate sends a `SELECT`.
4. The database returns the employee row.
5. Hibernate tracks the employee and the repository returns it to the service.
6. The service changes the managed salary and builds a response DTO. No additional repository call is needed.
7. The method body returns the DTO to the transaction interceptor, which asks the transaction manager to commit.
8. Hibernate flushes the changed employee and executes the update before the database commit.
9. After a successful commit, Spring closes the entity manager it opened for the transaction, detaching the employee.
10. The proxy returns the DTO to the controller, which serializes the response without traversing the detached employee.

Everything that follows in this chapter builds on this picture. Dirty checking determines which managed changes need to be synchronized at flush. `merge()` copies state into a managed target; it can accept a new or detached source, including one explicitly detached from a session that remains open. The first-level cache is the identity map you have just seen. When one of those behaves unexpectedly, ask the state question first: which context is this object in right now, and does that context still exist?

**Key points**

- In the example, Spring opens a context for the transaction and closes it afterward. SQL also runs before commit, including reads and explicit or automatic flushes.
- Loaded entities stay managed until they are detached, removed, or their context ends; commit alone is not always that boundary.
- Name the state before debugging the SQL.
