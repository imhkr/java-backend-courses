# Your First Entity

Imagine an internal tool that tracks courses. Without an ORM, adding a course means opening a connection, preparing an `INSERT`, binding values, and reading the generated key. Loading one means running a `SELECT` and copying each `ResultSet` column into a Java object.

That code can work, but each schema change makes you update SQL and mapping code together. A missed column or mismatched conversion can leave the object and row out of sync.

With an entity, you describe the mapping on a Java class. Hibernate uses that mapping to write and read rows, while your application works with `Course` objects.

We will map a course to a `courses` table with a generated ID, a title, and an active flag. The example also shows how to check that Hibernate really wrote and read a row.

**An entity is a Java class whose mapping metadata lets a JPA provider manage instances as rows in a database.**

## The Problem: Rows Versus Objects

A table stores rows of values. A Java class has fields, methods, and an identity in memory. A persistence provider needs a mapping between the two to know which class represents a row and which field corresponds to a column.

JPA provides annotations for that mapping. `@Entity` marks a class as persistent, `@Table` can name its table, `@Id` marks its identifier, and `@Column` can describe a column. Hibernate is the JPA provider in this lesson: it reads the mapping and performs the database work.

The mapping is declarative. You describe the structure once; you do not write an `INSERT` or `SELECT` for every basic entity operation.

## The Rules Your Class Must Follow

For this `Course` entity, use a non-final class, an identifier, and a public or protected no-argument constructor. JPA supports both field and property access. Putting `@Id` on a field selects field access for this mapping, so Hibernate reads and writes the persistent fields rather than calling getters and setters.

A simple entity like this has one identifier field. JPA also supports composite identifiers and inherited identifiers, so “one `@Id` field” is not a universal rule for every possible entity mapping. Field access is a common choice, but you can select the access strategy explicitly with `@Access` when needed.

```mermaid
classDiagram
    class Course {
        -Long id
        -String title
        -boolean active
        +getTitle() String
        +isActive() boolean
        +deactivate() void
    }
    class CourseRepository {
        <<interface>>
    }
    CourseRepository ..> Course : persists
```

The diagram shows a regular Java class and a repository that works with it; the entity’s mapping is declared through annotations.

### Pitfalls Beginners Hit

- **Using a primitive ID.** A new `long` has the value `0`, which is a poor signal for “not yet assigned.” A `Long` starts as `null`, making the unsaved state clear.
- **Making the entity final.** JPA entities must not be final, and persistent methods must not be final. Hibernate’s subclass-based proxies also need a class and methods they can override. Keep the entity and persistent methods non-final for portable mappings and proxy compatibility.
- **Using final persistent fields.** Hibernate needs to set persistent state when it hydrates an entity. Keep those fields non-final.
- **Relying on an implicit table name.** Names such as `Order` or `Group` may conflict with database keywords or naming conventions. An explicit `@Table` name makes this mapping predictable.

Records are usually a poor fit for entities: they are final, have final component fields, and do not have the required no-argument constructor. They are useful for data transfer and read-only projection shapes, which are separate concerns.

## How Hibernate Works With Your Class

At startup, Spring Boot discovers the application’s entity classes and supplies them to Hibernate. Hibernate reads their Jakarta Persistence annotations and builds an in-memory metamodel describing identifiers, tables, columns, and access strategy. Depending on the schema configuration, the provider can then create, validate, or update schema objects.

```mermaid
flowchart LR
    A["Application starts"] --> B["Spring Boot discovers entity classes"]
    B --> C["Hibernate reads mapping annotations"]
    C --> D["Hibernate builds the metamodel"]
    D --> E["Schema action follows configuration"]
```

This flow shows the startup mapping process; schema changes depend on configuration and should not be confused with ordinary entity reads and writes.

At runtime, Hibernate uses the mapping when it inserts or loads a row. For a load, it creates an entity and fills its mapped state from the result. With field access, it does not need to call your setters. Hibernate also tracks managed entity state so it can detect changes later; dirty checking is covered in the persistence-context lessons.

Proxying is relevant when Hibernate needs to represent an entity that can be loaded later, often through a relationship. A final class cannot be subclassed for that kind of proxy, which is why keeping entities non-final is a useful default even before you add relationships.

## Building Course and Verifying It

Create the entity with a protected no-argument constructor for the persistence provider and a public constructor for application code.

```java
package com.example.course;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "courses")
public class Course {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(name = "title", nullable = false, length = 100)
    private String title;

    @Column(name = "active", nullable = false)
    private boolean active;

    protected Course() {
        // Used by the persistence provider.
    }

    public Course(String title) {
        this.title = title;
        this.active = true;
    }

    public Long getId() {
        return id;
    }

    public String getTitle() {
        return title;
    }

    public boolean isActive() {
        return active;
    }

    public void deactivate() {
        this.active = false;
    }
}
```

`GenerationType.IDENTITY` requests an identifier generated by the database using an identity column. The exact DDL depends on the database. The `@Column` settings describe constraints for schema generation; they do not replace database migrations in a production system.

A Spring Data repository gives the test a simple way to save and find the entity. Its details belong to a later lesson.

```java
package com.example.course;

import org.springframework.data.jpa.repository.JpaRepository;

public interface CourseRepository extends JpaRepository<Course, Long> {
}
```

The application class lets Spring Boot discover the repository and entity in the same package tree.

```java
package com.example.course;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CourseApplication {

    public static void main(String[] args) {
        SpringApplication.run(CourseApplication.class, args);
    }
}
```

For a local experiment, configure schema creation and SQL logging in `application.yml`:

```yaml
spring:
  jpa:
    show-sql: true
    hibernate:
      ddl-auto: create-drop
```

`create-drop` creates the schema when the application starts and drops it when the application shuts down. Do not point this setting at a database whose data you need to keep. Add `spring-boot-starter-data-jpa` for the JPA integration, and for the test add `spring-boot-starter-data-jpa-test` plus an embedded database such as H2 on the test classpath.

The test uses `@DataJpaTest`, which loads a JPA-focused slice and runs each test in a transaction. `saveAndFlush` asks Hibernate to flush the write to the database; clearing the persistence context before the lookup makes the test verify a database read rather than merely reusing the already-managed object.

```java
package com.example.course;

import static org.assertj.core.api.Assertions.assertThat;

import jakarta.persistence.EntityManager;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;

@DataJpaTest
class CourseRepositoryTest {

    private final CourseRepository courses;
    private final EntityManager entityManager;

    @Autowired
    CourseRepositoryTest(
            CourseRepository courses,
            EntityManager entityManager) {
        this.courses = courses;
        this.entityManager = entityManager;
    }

    @Test
    void unsavedCourseHasNoId() {
        assertThat(new Course("Draft").getId()).isNull();
    }

    @Test
    void persistsCourseAndReadsItBack() {
        Course saved = courses.saveAndFlush(new Course("Intro to JPA"));
        assertThat(saved.getId()).isNotNull();

        entityManager.clear();

        Course loaded = courses.findById(saved.getId()).orElseThrow();
        assertThat(loaded.getTitle()).isEqualTo("Intro to JPA");
        assertThat(loaded.isActive()).isTrue();
    }
}
```

With an identity-generated key, Hibernate needs the database-generated value to populate the entity’s ID, so it may issue the insert earlier than a provider could with other generation strategies. The test’s `saveAndFlush` makes the write boundary explicit.

```mermaid
sequenceDiagram
    participant Test as CourseRepositoryTest
    participant H as Hibernate
    participant DB as Database
    Test->>H: saveAndFlush(new Course)
    H->>DB: INSERT course row
    DB-->>H: generated identifier
    H-->>Test: saved Course with identifier
    Test->>H: clear persistence context
    Test->>H: findById(identifier)
    H->>DB: SELECT course row
    DB-->>H: row values
    H-->>Test: hydrated Course
```

The sequence shows why clearing matters: the lookup occurs after Hibernate’s in-memory managed state has been cleared.

## What Your First Entity Is NOT

### It Is Not Saved Just Because It Exists

Calling `new Course("Intro to JPA")` creates an ordinary Java object. Hibernate does not persist it merely because the class has `@Entity`. It must be made persistent through an operation such as saving it with the repository or calling `EntityManager.persist`.

### It Is Not a DTO or a Record

An entity has persistence identity and is mapped to database state. A DTO is shaped for a boundary, such as an API response. Returning entities directly from a controller can expose fields unintentionally and can couple the API to persistence details. Keep those roles distinct.

### It Is Not a Production Schema Plan

`create-drop` is convenient for local work and disposable tests, but it can destroy data. Production schema changes should be managed with reviewed migrations. The entity mapping should agree with the schema; automatic schema creation is not a substitute for a production migration process.

## Putting It All Together

`Course` is a Java class mapped to `courses`. Its annotations describe the table, identifier, and columns; Hibernate uses that metadata to create and hydrate instances. The class has a no-argument constructor, a generated nullable `Long` ID, and non-final persistent state.

The test saves a course, flushes the write, clears the persistence context, and then loads the row again. That is a small but meaningful round-trip check: the second object is hydrated from database state rather than simply returned from the first-level cache.

The next lesson introduces the `EntityManager`, which provides the lower-level operations behind persistence and lookup. The same `Course` mapping will be used there.
