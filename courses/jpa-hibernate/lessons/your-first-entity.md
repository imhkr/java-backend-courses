# Your First Entity

The catalog can display *Night Trains*, but it forgets the book every time you restart the application. The title lives in a Java object, and PostgreSQL has never received it. You need to save the book and be able to find that same book again.

Using the title to find it seems easy until a second book has the same title. Give this book the number `104` instead. In PostgreSQL, that number is the **primary key**: the value the database uses to distinguish this row from every other row in the table.

You could write one SQL statement to insert the book and another to read it. With Jakarta Persistence, also called JPA, you declare a **mapping** instead: which table represents the Java class, which column identifies it, and where each value goes. Hibernate implements JPA and uses that mapping to perform the database work.

After the change, the catalog creates a `Book` with ID `104` and asks Hibernate to store it. A separate read asks for book `104` and gets back *Night Trains*. The read does not need the original Java object.

**An entity is a Java object with a persistent identity whose class tells JPA how to store and retrieve its state.**

## Map a Book to a Row

Start with the question you want the database to answer: “What is the title of book `104`?” You need a table, an identifier, and a place for the title. A **schema** is the database structure that defines those tables, columns, and constraints. A **constraint** is a rule the database enforces on stored data.

```mermaid
flowchart LR
    BI["Book.id"] --> PI["books.id"]
    BT["Book.title"] --> PT["books.display_title"]
```
1. `Book.id` holds the identifier in Java. Hibernate maps it to `books.id` and uses it to identify the book when it stores or retrieves it.
2. PostgreSQL enforces uniqueness on `books.id` with the primary key. Two books can have the same title, but they cannot share an ID.
3. `Book.title` maps to `books.display_title`. The different names let the Java code say `title` without requiring the database column to have the same name.

Put the following in `catalog-schema.sql` at the project root. Apply it yourself against a fresh local database; keeping it out of the application resources makes that step explicit.

```sql
CREATE TABLE books (
    id bigint PRIMARY KEY,
    display_title varchar(120) NOT NULL
);
```

Now put `Book.java` in the application's `com.example.catalog` package.

```java
package com.example.catalog;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

import java.util.Objects;

@Entity
@Table(name = "books")
public class Book {

    @Id
    private Long id;

    @Column(name = "display_title", nullable = false, length = 120)
    private String title;

    protected Book() { // JPA can construct a Book when it reads a row.
    }

    public Book(long id, String title) {
        this.id = id;
        this.title = Objects.requireNonNull(title, "title");
    }

    public Long getId() {
        return id;
    }

    public String getTitle() {
        return title;
    }
}
```

`@Entity` marks the class as a JPA entity. Its default entity name is `Book`. That is the name you would use in a query written in the Jakarta Persistence Query Language, or JPQL: `select book from Book book`. SQL uses `books`, the table name declared by `@Table`. `@Table` is optional when the default resolves to the table you want, but declaring it here makes the database contract visible.

`@Id` identifies the Java field that holds the primary key. It does not generate a value. There is no `@GeneratedValue` in this example, so the calling code must supply the ID before saving. There is also no `@Column` on `id`: its default column name is `id`, which already matches this schema. Do not change a book's ID after it becomes persistent; the ID identifies the row, not a detail about the book.

`@Column` makes the title mapping explicit. `name` gives Hibernate the column name, while `nullable` and `length` describe the intended column. Hibernate can use those details when it generates schema definitions. The `NOT NULL` and `varchar(120)` in the SQL are what enforce those rules in this database. Neither annotation setting makes the Java constructor check the length. The constructor rejects `null` because it calls `Objects.requireNonNull`, not because of `@Column`.

Because `@Id` and the other mapping annotations are on fields, this class uses **field access**: Hibernate reads and writes the fields rather than calling getters and setters to transfer their values. The fields can be private, and you do not need setters just to make JPA work. Keep the mapping annotations on the fields in this example; moving one to a getter does not reliably switch access for that attribute. Also, leaving off `@Column` does not make an ordinary field nonpersistent, as `id` demonstrates.

Keep the two constructors for different callers. Your code uses the public constructor to create a new book with an ID and a title. JPA requires a public or protected no-argument constructor so it can construct a book when reading stored state. The protected constructor leaves the object incomplete for a moment; Hibernate then fills its mapped fields before returning it to your code.

**Key points**
- `@Entity` marks the mapped class; `@Table` names the database table.
- `@Id` identifies a book but does not assign or generate its ID.
- `@Column` describes the mapping; the database schema enforces its constraints.

## Write and Read a Book

The annotations tell Hibernate what a book looks like in the database. They do not tell it *when* to save one. That instruction comes from an `EntityManager`, the JPA interface for operations such as storing a new entity or finding one by ID.

A **transaction** groups database work into a unit that can succeed or fail together. To **commit** is to finish that unit successfully; to **roll back** is to discard its uncommitted changes. Use one transaction for the write and another for the read. This shows that the read can recover the title from the database rather than from the object used to write it.

```mermaid
flowchart TD
    P["Demo profile"] --> R["BookDemo"]
    R -->|create| W["Catalog write"]
    W -->|persist| E["EntityManager"]
    R -->|loadTitle after create returns| L["Catalog read"]
    L -->|find| E
```
1. The `Demo profile` enables `BookDemo`. A Spring profile is a named switch for including selected parts of the application; without this switch, startup does not insert a sample book.
2. `BookDemo` calls `create`, which enters the `Catalog write` operation with ID `104` and its title.
3. The `Catalog write` operation passes the new book to `EntityManager` through `persist`. Spring completes the write transaction before `create` returns to `BookDemo`.
4. Only after that return does `BookDemo` call `loadTitle`, entering the separate `Catalog read` operation.
5. The `Catalog read` operation calls `find` on `EntityManager` with the entity class and ID. It takes the title from the resulting book and returns the string.

Use the Spring Boot project from the setup lesson with `spring-boot-starter-data-jpa`, the PostgreSQL JDBC driver (`org.postgresql:postgresql`) on the runtime classpath, and the Spring Boot Maven plugin. JDBC is the Java interface Hibernate uses to send SQL to the driver. This example assumes one database and the default Spring Data JPA configuration. Use the following as your application entry point rather than adding a second `@SpringBootApplication` class.

```java
package com.example.catalog;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CatalogApplication {

    public static void main(String[] args) {
        SpringApplication.run(CatalogApplication.class, args);
    }
}
```

Put the two database operations in `Catalog.java`. Spring supplies the `EntityManager` through the constructor. The `@Transactional` annotation tells Spring which method calls should run inside a transaction.

```java
package com.example.catalog;

import jakarta.persistence.EntityManager;

import java.util.NoSuchElementException;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class Catalog {

    private final EntityManager entityManager;

    public Catalog(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void create(long id, String title) {
        entityManager.persist(new Book(id, title)); // Request an insert.
    }

    @Transactional
    public String loadTitle(long id) {
        Book book = entityManager.find(Book.class, id);
        if (book == null) {
            throw new NoSuchElementException("No book with id " + id);
        }
        return book.getTitle();
    }
}
```

`persist` is for a new book, not “insert or update whichever matches.” `find` looks up the entity by its primary key and returns `null` if the row is missing. `loadTitle` makes that absence explicit instead of returning a null title, which the schema does not permit for a stored book.

Put the startup demonstration in `BookDemo.java`. An `ApplicationRunner` runs after Spring has set up the application, so it can call the configured service. Keeping the runner separate also matters for transactions: the calls enter `Catalog` through Spring rather than one `Catalog` method calling another on the same object.

```java
package com.example.catalog;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

@Component
@Profile("entity-demo")
public class BookDemo implements ApplicationRunner {

    private final Catalog catalog;

    public BookDemo(Catalog catalog) {
        this.catalog = catalog;
    }

    @Override
    public void run(ApplicationArguments args) {
        long bookId = 104L;
        catalog.create(bookId, "Night Trains");
        String title = catalog.loadTitle(bookId);
        System.out.printf("Loaded book %d: %s%n", bookId, title);
    }
}
```

Configure the connection in `src/main/resources/application.yml`. The database and login role must already exist. `validate` tells Hibernate to check the mapping against the schema it finds, not to create or update the tables.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/catalog
    username: ${CATALOG_DB_USER:catalog}
    password: ${CATALOG_DB_PASSWORD}
  jpa:
    hibernate:
      ddl-auto: validate
```

**Key points**
- `new Book(...)` constructs an object; `persist` asks JPA to store it.
- `find(Book.class, id)` reads by primary key, not by title.
- The demo calls the service twice so the write commits before the read starts.

## Under the Hood

### What Spring and Hibernate Build at Startup

Spring Boot finds the JPA classes under `com.example.catalog`, the package of `CatalogApplication`. That search has a different purpose from the component scan that finds `Catalog`: the service becomes a Spring bean, while `Book` becomes a class that Hibernate knows how to store. Spring does not put a ready-made `Book` in the application context.

Spring's `LocalContainerEntityManagerFactoryBean` prepares the **persistence unit**, the description of the managed classes and database configuration that the JPA provider needs. Spring's `HibernateJpaVendorAdapter` supplies the Hibernate integration. Hibernate reads `Book`'s annotations and builds a `SessionFactory`, its implementation of JPA's `EntityManagerFactory`. The factory is shared by the application; it is not recreated for each book or transaction.

The factory holds the runtime mapping. For `Book`, Hibernate builds an `EntityPersister`, which knows the entity's identifier, mapped properties, and table and column mappings. Hibernate can reuse that information instead of rediscovering the meaning of `@Id` and `@Column` each time you save a book. With `ddl-auto: validate`, Hibernate also inspects the database structure at startup. If `books` is missing, the application fails before `BookDemo` runs. That check is not proof that every database constraint matches the Java declarations.

### What Happens on `catalog.create`

A **persistence context** is the set of entities Hibernate is tracking for a unit of work. Think of it as an identity lookup plus the bookkeeping Hibernate needs to manage those objects. In this example, the write gets a fresh context and the read gets a different one.

A **proxy** is an object that stands in front of another object and can perform work before or after forwarding a call. Spring puts a transaction proxy in front of `Catalog`. The `EntityManager` reference injected into `Catalog` is also a forwarding object, but with a different job: it routes JPA operations to the entity manager associated with the current transaction.

```mermaid
sequenceDiagram
    participant D as Demo
    participant S as Spring
    participant C as Catalog
    participant H as Hibernate
    participant P as PostgreSQL
    D->>S: create book 104
    S->>H: Open context and begin
    S->>C: Invoke create
    C->>H: Persist new Book
    C-->>S: Return from method
    S->>H: Commit write transaction
    H->>P: Execute insert
    H->>P: Commit transaction
    P-->>H: Confirm commit
    H-->>S: Commit complete
    S-->>D: Return successfully
```
1. `Demo` calls `catalog.create(104L, "Night Trains")`. The call first reaches `Spring` because the runner holds the transaction proxy for `Catalog`.
2. `Spring` uses `TransactionInterceptor` to apply `@Transactional`. `JpaTransactionManager` opens an entity manager from the factory and begins a transaction with `Hibernate`. Spring binds the entity manager to the calling thread through `TransactionSynchronizationManager` so the work that follows can use it.
3. `Spring` invokes the body of `Catalog.create`. The transaction is already active when `Catalog` constructs the `Book` and calls `persist`.
4. `Catalog` calls the shared entity manager created by `SharedEntityManagerCreator`, which forwards `persist` to the current `Hibernate` session. Hibernate tracks the book under an `EntityKey`, which ties the identifier to the entity mapping, and puts insert work in its `ActionQueue`. The identifier is already known, so there is no need to insert early just to obtain it.
5. `Catalog` returns from the method body to `Spring`. That return does not yet reach `Demo`; the proxy still has to finish the transaction.
6. `Spring` asks `Hibernate` to commit. Before committing, Hibernate **flushes**: it sends pending database changes to the database so they are part of this transaction.
7. `Hibernate` executes an `INSERT` against `PostgreSQL` through a JDBC `PreparedStatement`. The statement binds `104` and `Night Trains` as parameters rather than splicing them into the SQL text. PostgreSQL checks the row against the column and primary-key rules.
8. `Hibernate` asks `PostgreSQL` to commit the transaction through JDBC. A successful insert statement and a successful commit are separate events; until commit, the write is still part of an open transaction.
9. `PostgreSQL` confirms the commit. If the insert had failed, for example because `104` already existed, this would instead be an error path and the call would not report success.
10. `Hibernate` returns control to `Spring` after the commit. Spring unbinds the entity manager from the thread and closes it because this transaction opened it.
11. `Spring` returns successfully to `Demo`. Only now does the runner make its next call.

These steps run on the same Java calling thread in this example. The `ActionQueue` holds work for the session; it is not a queue serviced by a background writer. Deferring the insert until flush lets Hibernate organize pending changes, but it also means the error can surface during commit rather than on the line that calls `persist`.

### What Happens on `catalog.loadTitle`

The proxy starts another transaction when the runner calls `loadTitle`. The new persistence context does not contain the first transaction's `Book`. Hibernate checks the current context for the requested identity, then, with no shared entity cache configured here, sends a `SELECT` for the row with ID `104`.

Hibernate turns that row into a Java object. For this mapping, it constructs a `Book` using the no-argument constructor, writes the fields using field access, and associates the object with the current context. It does not call `new Book(104L, "Night Trains")`. That public constructor is an entry point for your application, not a rule Hibernate replays on reads.

If you called `find` again for the same book in the same context, Hibernate could return the already tracked object instead of reconstructing it. Here, `Catalog` extracts the title and returns only the string. The read transaction ends, and the caller doesn't need the context to print that value.

### See It Yourself

Add `src/main/resources/application-entity-demo.yml` to enable these logs only when the demo profile is active:

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

On a fresh run, look for an `INSERT` into `books` followed by a `SELECT` constrained by `id`. The SQL log shows the statements; the bind log shows values such as `104` sent separately. Column order and aliases are not part of your mapping contract. If you're stepping through a debugger, break in `Catalog.create` and then in `JpaTransactionManager.doCommit` to see the service body return before the commit runs. Put another breakpoint in the protected `Book` constructor to watch Hibernate build the object on the read.

Keep bind logging off in production unless you have a specific, controlled reason to enable it. Values can contain sensitive data, and logging them adds work for every statement you trace.

**Key points**
- Hibernate builds and reuses the mapping at startup; it tracks objects in a transaction's persistence context at runtime.
- `persist` registers the new object and its insert work; flush sends the statement to PostgreSQL.
- A fresh read uses the primary key and rebuilds the object from the stored row.

## Keep the Mapping Honest

A first run with one book proves the wiring. It does not prove that the ID scheme works when two callers write at once. If two callers submit the same assigned ID, the database, not a preliminary Java check, must decide whether both writes can succeed.

```mermaid
flowchart TD
    A["Transaction A inserts id 104"] --> B["Transaction B tries id 104"]
    B --> C["B waits for A"]
    C -->|A commits| D["B gets a duplicate-key error"]
    C -->|A rolls back| E["B can insert id 104"]
```
1. `Transaction A inserts id 104` while there is no committed book with that ID, but A has not committed yet.
2. `Transaction B tries id 104` with another otherwise valid insert. The primary key prevents both rows from becoming committed.
3. `B waits for A` because PostgreSQL cannot decide whether the competing key will survive until A finishes. This path assumes B does not time out while waiting.
4. If A commits, `B gets a duplicate-key error`: the key now belongs to the committed row.
5. If A rolls back, `B can insert id 104`: A has left no conflicting row, and B can proceed if nothing else blocks the insert.

Don't allocate IDs using `MAX(id) + 1`. Two transactions can read the same maximum before either inserts. In this lesson the caller assigns `104` explicitly. In a real import, keep assigned IDs only if an authoritative source owns that key space. If you do not have such a source, use a database-backed generation strategy rather than inventing an allocator in application code.

Don't treat a duplicate as success or blindly retry it. The conflicting row may refer to a different book. Also, avoid holding the write transaction open while calling a remote service or waiting on unrelated work. Under load, an open transaction can delay competing writers, and waiting writers can hold database connections that other requests need. Keep the transaction focused on the database work it must complete.

Column rules have a similar split. A valid Java `String` is not necessarily a valid value for `display_title`. Try these as separate transactions in an interactive `psql` session against the lesson database. Both roll back so neither changes the sample data.

```sql
BEGIN;
INSERT INTO books (id, display_title)
VALUES (105, repeat('x', 121)); -- Wrong: the value exceeds varchar(120).
ROLLBACK;

BEGIN;
INSERT INTO books (id, display_title)
VALUES (105, 'City Maps'); -- Fits the column and supplies a non-null title.
ROLLBACK;
```

The first insert fails in PostgreSQL even though no Java code runs. The rollback clears that failed transaction so you can try the second insert. For an application that accepts titles from users, validate them at the input boundary to give a useful error before making the database call. Keep the database rules as well, because imports and other writers can bypass that input boundary.

One more pitfall is easy to miss because the Java compiler accepts it. This **wrong** version compiles, but it omits the constructor JPA requires. It lives outside `com.example.catalog` so the demo does not discover it.

```java
package com.example.entitypitfalls;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "books")
public class ConstructorOnlyBook {

    @Id
    private Long id;

    @Column(name = "display_title", nullable = false, length = 120)
    private String title;

    public ConstructorOnlyBook(long id, String title) { // Wrong: no no-arg constructor.
        this.id = id;
        this.title = title;
    }
}
```

Use the protected no-argument constructor in `Book` instead. Testing only the creation path won't catch this mistake: application code already has a constructor for creating a book, while Hibernate needs a way to instantiate one on a fresh read. A write-then-read test across two transactions exercises both paths.

**Key points**
- Use an authoritative source for assigned IDs and let the primary key settle conflicts.
- Validate input for useful errors, and keep database constraints for every writer.
- Verify that Hibernate can reconstruct the entity, not just insert it.

## What an Entity Is NOT

The annotations on `Book` specify how it participates in persistence. They do not make it responsible for the rest of the application.

```mermaid
flowchart TD
    C["Catalog"] -->|constructs| B["Book"]
    B -->|mapped to| T["books"]
    S["Schema SQL"] -->|creates| T
    C -->|returns| R["Title string"]
```
1. `Catalog` constructs a `Book` with application data. It does not ask Spring for a bean named `Book` for each new row.
2. `Book` is mapped to `books`. Hibernate uses that mapping to translate between Java fields and columns while doing database work.
3. `Schema SQL` creates `books`. That is a database setup step with its own owner, separate from the code that uses the table.
4. `Catalog` returns a `Title string` from the read. The caller can use the value without having access to the entity or the objects Hibernate uses to track it.

### Not a Spring Bean

`Catalog` is a Spring bean: Spring creates it, supplies its dependencies, and can intercept its transaction calls. A `Book` represents one book, so `Catalog` can construct many books, and Hibernate can build more while reading rows. Don't add `@Component` to `Book` to make JPA discover it, and don't inject a single book into the service. Entity discovery and service creation solve different problems.

### Not a Schema Migration

A **migration** is a versioned change applied to an existing database. Changing `length = 120` to `length = 200` in Java does not widen the deployed `display_title` column when you run with `validate`. Change the database deliberately and plan when old and new application versions will use it. For example, if the new version starts accepting 200 characters before the column is widened, writes that the application accepts still fail in PostgreSQL.

### Not an API Contract

An API contract describes what callers receive and can depend on. The fields of a mapped class describe what Hibernate stores. The two can overlap without being the same. `loadTitle` returns a string because that is all its caller needs. If a caller eventually needs several values, define a response type for those values rather than exposing every mapped field and making later storage changes visible to callers.

**Key points**
- Spring manages the service; Hibernate manages entity instances in a persistence context.
- Mapping changes do not replace deliberate schema changes.
- Return what the caller needs, not necessarily the object Hibernate loads.

## Putting It All Together

Use a local PostgreSQL database named `catalog` and a role named `catalog` with permission to create the lesson table and read and write its rows. Set `CATALOG_DB_PASSWORD` in your shell to that role's password. If you chose another role, set `CATALOG_DB_USER` and use that name in the `psql` commands too.

```mermaid
flowchart LR
    S["Apply schema"] --> W["Run demo write"]
    W --> R["Read in new transaction"]
    R --> V["Verify with psql"]
```
1. `Apply schema` creates `books` in PostgreSQL before Hibernate checks the mapping.
2. `Run demo write` starts the application with the demo profile. The runner creates book `104`, and its write transaction commits.
3. `Read in new transaction` looks up `104` through JPA and prints the title returned from the stored row.
4. `Verify with psql` uses a separate database client to confirm that the committed row exists independently of the Java application.

Apply the schema once to the fresh database, then start the app:

```bash
psql -h localhost -U catalog -d catalog -v ON_ERROR_STOP=1 -f catalog-schema.sql
mvn spring-boot:run -Dspring-boot.run.profiles=entity-demo
```

The runner prints this line after the write and read both succeed:

```text
Loaded book 104: Night Trains
```

Check the row directly from a separate terminal:

```bash
psql -h localhost -U catalog -d catalog \
  -c 'SELECT id, display_title FROM books WHERE id = 104;'
```

The row should contain `104` and `Night Trains`. The Java output proves Hibernate could reconstruct the book and read its title. The separate SQL query proves the write committed to the database you configured. If you run the demo again without changing anything, it attempts to insert `104` again and fails. That is the expected result for an insert with an existing key. To replay the exercise, delete only the demo row in your disposable database.

```sql
DELETE FROM books WHERE id = 104; -- Reset only the lesson data.
```

When the example fails, use the point of failure to narrow the search. A startup failure about a missing table points to schema setup or the database URL. A duplicate key on the write points to the assigned ID. A failure only on a fresh read points to how Hibernate finds or reconstructs the book. Keeping these steps separate gives you somewhere specific to look.

**Key points**
- Apply the schema, commit one write, and confirm the row from a separate read.
- A second insert with the same ID is a conflict, not an update.
- Keep identity, mapping, and the instruction to write separate when debugging.
