# The EntityManager

Imagine you are adding a course enrollment feature. With JDBC, you build an `INSERT`, bind each value, then write more code to map a result row back into a Java object. That approach works, but repeats the same mapping work for every table.

With JPA, you can call `entityManager.persist(enrollment)` instead. Hibernate, the JPA provider in this example, handles the mapping between the Java object and database row. You still need to understand when that work reaches the database.

The important idea is the persistence context. If an entity is managed there, changing one of its fields is enough for JPA to detect the change and write an update when it flushes. You do not call a separate save method for every edit.

There are also practical boundaries to understand. A write needs a transaction, and an `EntityManager` is not safe to share between request threads. Spring helps with both, but its proxy does not make the underlying entity manager thread-safe.

**The `EntityManager` is the Jakarta Persistence API you use to find, persist, and remove entities, while it manages a persistence context that tracks entity instances during a unit of work.**

## One Unit of Work, One Persistence Context

An `EntityManagerFactory` creates entity managers and is normally built once for the application. It is safe for concurrent use. An `EntityManager`, in contrast, is not thread-safe: it holds state, including the persistence context. In a Spring application, you usually inject a shared proxy rather than create and manage entity managers yourself.

A persistence context keeps track of the entities currently managed by its entity manager. Within it, there is at most one managed entity instance for a given entity type and identifier. So, if an entity is still managed, calling `find()` for its identifier returns that same Java object without needing another database query.

```mermaid
flowchart LR
    A["New CourseEnrollment object"] -->|"persist"| B["Managed in persistence context"]
    B -->|"find same type and id"| B
    B -->|"remove"| C["Marked for removal"]
    B -->|"flush changes"| D["SQL sent to database"]
```

This shows common transitions, but it is not a full entity lifecycle diagram: in particular, flushing sends SQL without itself committing the transaction.

The main methods to recognize are:

- `persist(entity)` makes a new entity managed. It returns `void`; you continue using the same object.
- `find(Entity.class, id)` returns a managed entity, or `null` when no matching row exists.
- `remove(entity)` marks a managed entity for deletion. It does not accept an arbitrary detached object.
- `createQuery(jpql, ResultType.class)` creates a typed JPQL query; querying is covered later in the course.
- `getReference(Entity.class, id)` can provide a reference without immediately loading the entity state. The provider may defer checking whether the row exists; an `EntityNotFoundException` can occur when the reference is accessed, and the check may happen earlier.

Use `find()` when you need the entity’s state or want to handle a missing row directly. Consider `getReference()` when you only need a reference, such as to associate another entity, and do not need to read its fields. Do not rely on it as a guaranteed way to avoid a query or to detect a missing row at a particular moment.

## How Spring Hands You an EntityManager

A Spring service is usually a singleton, shared across request threads. Injecting one raw entity manager and using it concurrently would be unsafe. Spring instead provides a shared proxy for injection: calls are routed to an entity manager associated with the current transaction.

```mermaid
sequenceDiagram
    participant S as EnrollmentService
    participant P as Injected EntityManager proxy
    participant T as Spring transaction
    participant E as Transaction-bound EntityManager
    S->>P: persist(enrollment)
    P->>T: Find the EntityManager for this transaction
    T-->>P: Return the bound EntityManager
    P->>E: persist(enrollment)
    Note over E: Changes are flushed as needed
```

The proxy lets a singleton service hold an `EntityManager` field safely; the underlying entity manager is still used within the appropriate transaction.

Put `@Transactional` on a service method that defines a unit of work. A write operation such as `persist()` or `remove()` needs an active transaction. Spring’s transaction annotations are applied when a method call passes through Spring’s transaction proxy; self-invocation within the same object does not start a new transaction. Spring Boot configures the JPA infrastructure, so application code normally does not create an `EntityManagerFactory` or call `createEntityManager()` directly.

## Building an Enrollment Service

This entity has an identifier and two basic properties. It includes a protected no-argument constructor, as required for portable JPA entity construction.

```java
package com.example.enrollment;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;

@Entity
public class CourseEnrollment {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    private String studentName;
    private String courseCode;

    protected CourseEnrollment() {
    }

    public CourseEnrollment(String studentName, String courseCode) {
        this.studentName = studentName;
        this.courseCode = courseCode;
    }

    public Long getId() {
        return id;
    }

    public String getStudentName() {
        return studentName;
    }

    public String getCourseCode() {
        return courseCode;
    }

    public void setStudentName(String studentName) {
        this.studentName = studentName;
    }
}
```

`IDENTITY` uses a database-generated identifier. Hibernate may need to execute the insert during `persist()` to obtain that identifier, so do not assume that every insert waits until commit. More generally, a persistence operation can cause SQL before transaction commit: flushing can occur at commit and may also happen earlier, such as before certain queries.

The service below uses constructor injection. The injected `EntityManager` is the Spring-managed proxy described above.

```java
package com.example.enrollment;

import jakarta.persistence.EntityManager;
import java.util.Optional;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class EnrollmentService {

    private final EntityManager entityManager;

    public EnrollmentService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public Optional<CourseEnrollment> findById(Long id) {
        return Optional.ofNullable(
                entityManager.find(CourseEnrollment.class, id));
    }

    @Transactional
    public CourseEnrollment create(CourseEnrollment enrollment) {
        entityManager.persist(enrollment);
        return enrollment;
    }

    @Transactional
    public boolean rename(Long id, String newName) {
        CourseEnrollment managed =
                entityManager.find(CourseEnrollment.class, id);
        if (managed == null) {
            return false;
        }

        managed.setStudentName(newName);
        return true;
    }

    @Transactional
    public boolean deleteById(Long id) {
        CourseEnrollment managed =
                entityManager.find(CourseEnrollment.class, id);
        if (managed == null) {
            return false;
        }

        entityManager.remove(managed);
        return true;
    }
}
```

In `rename()`, the entity returned by `find()` is managed. Changing its name is enough: Hibernate detects the difference and writes an update when the persistence context flushes. `deleteById()` first loads the entity, then marks it for removal. These examples keep the unit of work in the service instead of making callers manage entity state themselves.

A focused JPA test can import this service into a `@DataJpaTest` slice. The test below flushes and clears the test persistence context before checking the database-backed result; without that step, a test can read the same in-memory managed entity and fail to verify that the change reached the database.

```java
package com.example.enrollment;

import static org.assertj.core.api.Assertions.assertThat;

import jakarta.persistence.EntityManager;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;
import org.springframework.context.annotation.Import;

@DataJpaTest
@Import(EnrollmentService.class)
class EnrollmentServiceTest {

    @Autowired
    private EnrollmentService service;

    @Autowired
    private EntityManager entityManager;

    @Test
    void renameIsVisibleAfterFlushAndClear() {
        CourseEnrollment enrollment =
                service.create(new CourseEnrollment("Ada", "JPA-101"));
        Long id = enrollment.getId();

        assertThat(service.rename(id, "Ada Lovelace")).isTrue();

        entityManager.flush();
        entityManager.clear();

        CourseEnrollment reloaded =
                entityManager.find(CourseEnrollment.class, id);
        assertThat(reloaded).isNotNull();
        assertThat(reloaded.getStudentName()).isEqualTo("Ada Lovelace");
    }

    @Test
    void deleteRemovesEnrollment() {
        CourseEnrollment enrollment =
                service.create(new CourseEnrollment("Ada", "JPA-101"));
        Long id = enrollment.getId();

        assertThat(service.deleteById(id)).isTrue();

        entityManager.flush();
        entityManager.clear();

        assertThat(entityManager.find(CourseEnrollment.class, id)).isNull();
    }
}
```

`@DataJpaTest` runs each test in a transaction that is normally rolled back afterward. The service’s transactional methods join that test transaction. These checks verify that changes were flushed and can be read back, but they do not test behavior after a real commit.

## Production Pitfalls

**Calling a write without a transaction.** JPA write operations need a transaction. Make sure the method that owns the unit of work runs within one; otherwise a write can fail with `TransactionRequiredException`.

```mermaid
flowchart TD
    A["Call a write operation"] --> B{"Transaction active?"}
    B -->|"No"| C["Write fails with TransactionRequiredException"]
    B -->|"Yes"| D["Changes can be flushed in the transaction"]
```

The transaction is required for the write, but the exact time SQL runs can vary; a flush is not the same as a commit.

**Creating and storing your own entity manager.** `EntityManagerFactory.createEntityManager()` gives you an entity manager whose lifecycle you must manage, including closing it. Do not keep one in a singleton field or share it between threads. Inject the Spring-managed proxy instead.

**Accessing unloaded data after the transaction.** A lazy association may need an open persistence context to load. If it is accessed after the associated entity manager is closed, Hibernate can throw `LazyInitializationException`. Load the data your use case needs within the transaction or return a DTO. For a web application, you can disable open-in-view in `application.yml` to avoid relying on a persistence context being available during view rendering:

```yaml
spring:
  jpa:
    open-in-view: false
```

**Calling `merge()` on an entity you already loaded.** If an entity is managed in the current persistence context, update its fields directly. `merge()` is intended for copying the state of a detached entity into a managed instance; it is not a general-purpose replacement for changing a managed object. Detached entities and merge behavior are covered later in the course.

## What the EntityManager Is NOT

### It Is Not a Cache Across Requests

The persistence context is associated with an entity manager, not shared as an application-wide cache. A later request usually uses a different persistence context and may run its own query. The first-level cache only helps while the relevant entity remains managed in the current persistence context.

### It Is Not the Transaction

The entity manager tracks and operates on entities. A transaction controls whether database work is committed or rolled back. They work together, but they are different things: flushing sends pending SQL, while committing makes the transaction’s database changes durable according to the database’s transaction behavior.

### It Is Not a Spring Data Repository

You can use an `EntityManager` directly, as this lesson does. Spring Data JPA repositories build on JPA and provide a higher-level data access style. Understanding `find()`, `persist()`, and the persistence context helps you reason about the behavior behind repository methods.

## Putting It All Together

Use the `EntityManager` to work with entities inside a persistence context. In Spring, inject its shared proxy into a service and put the unit of work inside a transaction. Find an entity, change its fields, and let dirty checking handle updates; load an entity before removing it. Remember that SQL can be sent before commit, that an entity manager must not be shared between threads, and that the persistence context is not a cache shared across requests.
