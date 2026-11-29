# What is ORM?

Picture a small order service written in plain JDBC. The first endpoint, "get order by id", takes forty lines: open a connection, prepare a statement, bind a parameter, walk a `ResultSet`, copy six columns into a Java object, close everything in the right order, and translate `SQLException` into something the caller understands.

The second endpoint loads the order's line items. Another forty lines, almost identical. The third endpoint saves a new order with its items, and now you are juggling generated keys, a transaction, and a batch insert. By the tenth endpoint, a third of the codebase is copying values between `ResultSet` columns and Java fields.

Then someone renames the `customer_email` column. The compiler says nothing, because the column name lives inside a string. The bug shows up in production as a `SQLException` at 2 a.m.

Object-relational mapping exists because this pattern repeats in nearly every business application. The data lives in tables. The logic lives in objects. Something has to move values between the two, and writing that something by hand for every class is slow, repetitive, and easy to get wrong.

This lesson explains what an ORM actually does, what it costs you, and where it fits next to the alternatives you will meet in real projects.

## The problem: two models of the same data

A relational database stores facts as rows in tables, linked by foreign keys. You ask questions with SQL, a declarative language that says *what* you want, not *how* to walk to it.

A Java program stores state as objects in a heap, linked by references. You navigate with method calls: `order.getCustomer().getAddress().city()`.

Both are good at their job. Tables are excellent for sharing data between many programs, enforcing constraints, and answering ad-hoc questions. Objects are excellent for encapsulating behaviour. The trouble starts at the boundary, where every read turns rows into objects and every write turns object changes back into `INSERT`, `UPDATE`, and `DELETE` statements.

Without help, that boundary code is yours to write and maintain, for every entity, for the life of the application.

## The core idea

**An ORM is a library that maps classes to tables and object state to rows, then generates and runs the SQL needed to keep the two in sync.**

You describe the mapping once, usually with annotations on the class. From then on you work with objects: load one, change a field, add an element to a collection. The ORM tracks what changed and issues the SQL at the right moment, inside your transaction.

In Java the standard for this is **Jakarta Persistence** (still widely called JPA), currently at version 3.2. **Hibernate ORM 7** is the most widely used implementation of it, and it is what Spring Boot 4.1 uses by default when you add the JPA starter.

```mermaid
flowchart LR
    A[Your service code] -->|find, persist, modify| B[EntityManager]
    B --> C[Persistence context<br/>tracked entities]
    C -->|flush: generated SQL| D[JDBC driver]
    D --> E[(Relational database)]
    E -->|ResultSet rows| D
    D -->|hydrate objects| C
```

Your code talks only to the `EntityManager`; the ORM keeps a set of tracked objects, turns changes into SQL at flush time, and turns result rows back into objects on the way in.

## Raw JDBC first, so you know what is being automated

Here is a complete JDBC repository for a single table. It is correct, and that is the point: this is the code a careful developer writes when there is no ORM.

```sql
CREATE TABLE customer (
    id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name       VARCHAR(100) NOT NULL,
    email      VARCHAR(200) NOT NULL UNIQUE,
    created_at TIMESTAMP    NOT NULL
);
```

The row type is a record in its own file:

```java
// Customer.java
package com.example.jdbc;

import java.time.Instant;

public record Customer(Long id, String name, String email, Instant createdAt) {}
```

The repository sits next to it in the same package:

```java
// JdbcCustomerRepository.java
package com.example.jdbc;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.Optional;
import javax.sql.DataSource;

class JdbcCustomerRepository {

    private final DataSource dataSource;

    JdbcCustomerRepository(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    Optional<Customer> findById(long id) {
        var sql = "SELECT id, name, email, created_at FROM customer WHERE id = ?";
        try (Connection con = dataSource.getConnection();
             PreparedStatement ps = con.prepareStatement(sql)) {
            ps.setLong(1, id);
            try (ResultSet rs = ps.executeQuery()) {
                if (!rs.next()) {
                    return Optional.empty();
                }
                return Optional.of(new Customer(
                        rs.getLong("id"),
                        rs.getString("name"),
                        rs.getString("email"),
                        rs.getTimestamp("created_at").toInstant()));
            }
        } catch (SQLException e) {
            throw new IllegalStateException("Failed to load customer " + id, e);
        }
    }

    Customer insert(String name, String email) {
        var sql = "INSERT INTO customer (name, email, created_at) VALUES (?, ?, ?)";
        var now = Instant.now();
        try (Connection con = dataSource.getConnection();
             PreparedStatement ps = con.prepareStatement(sql, Statement.RETURN_GENERATED_KEYS)) {
            ps.setString(1, name);
            ps.setString(2, email);
            ps.setTimestamp(3, Timestamp.from(now));
            ps.executeUpdate();
            try (ResultSet keys = ps.getGeneratedKeys()) {
                keys.next();
                return new Customer(keys.getLong(1), name, email, now);
            }
        } catch (SQLException e) {
            throw new IllegalStateException("Failed to insert customer " + email, e);
        }
    }

    void updateEmail(long id, String newEmail) {
        var sql = "UPDATE customer SET email = ? WHERE id = ?";
        try (Connection con = dataSource.getConnection();
             PreparedStatement ps = con.prepareStatement(sql)) {
            ps.setString(1, newEmail);
            ps.setLong(2, id);
            ps.executeUpdate();
        } catch (SQLException e) {
            throw new IllegalStateException("Failed to update customer " + id, e);
        }
    }
}
```

> **Note:** `javax.sql.DataSource` is part of the JDK itself, not Java EE, so it keeps the `javax` package even in a Jakarta EE 11 world. Everything persistence-related that came from Java EE now lives under `jakarta.*`.

Count what is happening per method: SQL in a string, parameter binding by position, column-to-field copying, resource cleanup, and exception translation. None of it is business logic. Every new column touches several of these places, and none of them are checked by the compiler.

Notice also what is missing. There is no transaction spanning `findById` and `updateEmail`, so a read-modify-write is not atomic unless you thread a `Connection` through by hand. There is no caching, so loading the same customer twice in one request hits the database twice.

## The same thing with JPA

Now the JPA version. The entity describes the mapping once:

```java
package com.example.customer;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import java.time.Instant;

@Entity
public class Customer {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(nullable = false, length = 100)
    private String name;

    @Column(nullable = false, unique = true, length = 200)
    private String email;

    @Column(name = "created_at", nullable = false)
    private Instant createdAt;

    protected Customer() {
        // required by JPA
    }

    public Customer(String name, String email) {
        this.name = name;
        this.email = email;
        this.createdAt = Instant.now();
    }

    public Long getId() { return id; }
    public String getName() { return name; }
    public String getEmail() { return email; }

    public void changeEmail(String newEmail) {
        this.email = newEmail;
    }
}
```

And a service that uses it directly through the `EntityManager`:

```java
package com.example.customer;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class CustomerService {

    private final EntityManager em;

    public CustomerService(EntityManager em) {
        this.em = em;
    }

    @Transactional
    public Long register(String name, String email) {
        var customer = new Customer(name, email);
        em.persist(customer);
        return customer.getId();
    }

    @Transactional
    public void changeEmail(long id, String newEmail) {
        var customer = em.find(Customer.class, id);
        if (customer == null) {
            throw new IllegalArgumentException("No customer " + id);
        }
        customer.changeEmail(newEmail);
        // no save() call: the change is detected and flushed at commit
    }
}
```

Enable SQL logging to see what Hibernate sends:

```yaml
spring:
  jpa:
    show-sql: false
    properties:
      hibernate:
        format_sql: true
logging:
  level:
    org.hibernate.SQL: debug
    org.hibernate.orm.jdbc.bind: trace
```

Calling `changeEmail(1, "ada@new.example")` produces:

```text
select c1_0.id, c1_0.created_at, c1_0.email, c1_0.name
from customer c1_0
where c1_0.id=?
binding parameter (1:BIGINT) <- [1]
update customer
set created_at=?, email=?, name=?
where id=?
binding parameter (1:TIMESTAMP_UTC) <- [2026-11-02T09:14:03.112Z]
binding parameter (2:VARCHAR) <- [ada@new.example]
binding parameter (3:VARCHAR) <- [Ada Lovelace]
binding parameter (4:BIGINT) <- [1]
```

The `select` came from `em.find`. The `update` came from nowhere in your code. At commit, Hibernate compared the entity's current state with a snapshot taken when it was loaded, saw that `email` differed, and wrote the row. This is called **dirty checking**, and it is the single most important behaviour to understand about JPA.

> **Tip:** Use `logging.level.org.hibernate.SQL: debug` rather than `spring.jpa.show-sql: true`. The logger route goes through your logging framework with timestamps and thread names; `show-sql` prints straight to stdout.

By default Hibernate updates every mapped column, not only the changed one. That keeps the statement shape stable so it can be cached. You can change it per entity with Hibernate's `@DynamicUpdate`, which we cover later in the course.

## What an ORM gives you

**Mapping metadata in one place**
Column names, types, nullability, and relationships live on the entity. Rename a field and your IDE refactors every usage. Queries written in JPQL refer to entity and field names, so they are checked against the model when the persistence unit starts.

**A unit of work**
The persistence context collects every change made during a transaction and writes them together at flush. You change objects; the ORM decides the order of statements so foreign keys are satisfied.

**Identity within a transaction**
Loading customer 1 twice in the same persistence context returns the same Java instance, and the second load does not hit the database. That first-level cache removes a whole class of "two copies, which one wins?" bugs.

**Relationship navigation**
`order.getItems()` can load line items on demand. You decide per association whether it loads eagerly or lazily, and you can override that per query with fetch joins or entity graphs.

**Database portability for common SQL**
Hibernate's dialects generate the right pagination, identity, and sequence syntax for PostgreSQL, MySQL, Oracle, SQL Server, H2 and others. Your entity and JPQL code stays the same.

**Optimistic locking, auditing hooks, batching, second-level caching**
These are features you would otherwise build yourself, badly, under deadline.

## What it costs you

An ORM is not free. The automation that saves you code can also hide expensive work.

**Generated SQL you did not write**
If you never look at the SQL, you will eventually ship a page that runs 201 queries instead of 2. This is the famous N+1 problem: one query for the parent list, then one per row for a lazy association.

```text
select o1_0.id, o1_0.customer_id, o1_0.placed_at from orders o1_0
select c1_0.id, c1_0.email, c1_0.name from customer c1_0 where c1_0.id=?
select c1_0.id, c1_0.email, c1_0.name from customer c1_0 where c1_0.id=?
select c1_0.id, c1_0.email, c1_0.name from customer c1_0 where c1_0.id=?
... 197 more
```

**A state machine to learn**
Entities can be transient, managed, detached, or removed. Many bugs come from changing a detached object and wondering why nothing was saved, or from touching a lazy collection after the transaction closed.

**Memory and startup overhead**
Every managed entity has a snapshot for dirty checking. Loading 500,000 rows into one persistence context to process them is a classic way to exhaust the heap.

**A leaky abstraction for heavy SQL**
Window functions, recursive CTEs, vendor-specific JSON operators, and bulk reporting queries often read better as SQL. Hibernate 7's HQL supports more of this than older versions did, and native queries are always available, but the ORM's value drops as the query becomes less about entities.

> **Warning:** An ORM does not remove the need to know SQL. It moves SQL from "code you type" to "code you review in the logs". Teams that skip the review step are the ones who later blame the ORM for slow pages.

## Where ORM fits among the alternatives

Java gives you a spectrum of data-access styles. Knowing where each one sits helps you pick per use case instead of per religion.

| Approach | You write | Tool writes | Good for |
|---|---|---|---|
| Plain JDBC | SQL, mapping, resources | nothing | tiny tools, drivers, learning |
| Spring `JdbcClient` | SQL, row mapping | resources, exceptions | SQL-first services, reports |
| jOOQ | type-safe SQL in Java | SQL text, mapping | complex SQL, schema-first teams |
| JPA / Hibernate | entity mapping, some JPQL | most SQL, change tracking | rich domain models, CRUD-heavy apps |
| Spring Data JPA | repository interfaces | queries, boilerplate on top of JPA | standard repositories in Spring apps |

Many production systems mix them: JPA for the write side and aggregates, `JdbcClient` or jOOQ for read-heavy reporting. That is a sound design, not a failure of the ORM.

For contrast, here is the read query with Spring's `JdbcClient`, which removes JDBC ceremony but keeps you in charge of SQL:

```java
package com.example.jdbc;

import java.util.Optional;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
class CustomerQueries {

    private final JdbcClient jdbc;

    CustomerQueries(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    Optional<CustomerRow> findById(long id) {
        return jdbc.sql("SELECT id, name, email FROM customer WHERE id = :id")
                .param("id", id)
                .query(CustomerRow.class)
                .optional();
    }

    record CustomerRow(Long id, String name, String email) {}
}
```

There is no change tracking here. If you want the row updated, you write the `UPDATE`. For some code that explicitness is exactly right.

> **Interview:** "When would you *not* use JPA?" A strong answer names concrete cases: bulk ETL over millions of rows, analytics queries built around SQL features rather than entities, and schemas owned by another team where the domain model does not match the tables. Then mention that you can keep JPA for the rest of the app.

## What ORM is not

An ORM is not a replacement for database design. Indexes, constraints, normalisation, and migration scripts are still your job. Hibernate can generate a schema from entities, which is handy for tests and prototypes, but production schemas belong in versioned migrations with Flyway or Liquibase.

It is also not an object database. The data is still relational, other systems may read the same tables, and the database's constraints are the final word. Treat entities as a view onto the schema, not the other way round.

Finally, an ORM does not make transactions optional. Dirty checking, lazy loading, and the first-level cache all live inside a persistence context that is normally bound to a transaction. Most confusing JPA behaviour disappears once you know where your transaction starts and ends.

## Summary

An ORM maps classes to tables and keeps object state and rows in sync by generating SQL for you. In Java that means Jakarta Persistence 3.2 as the API and, most often, Hibernate ORM 7 as the engine underneath. Compared with raw JDBC, you stop writing parameter binding, row copying, and resource cleanup, and you gain a unit of work with dirty checking, identity guarantees, and relationship navigation.

The price is that SQL becomes something you review rather than type. Watch the logs, learn the entity lifecycle, and reach for `JdbcClient`, jOOQ, or native SQL where a query is about data shapes rather than entities. The rest of this course is about using the ORM deliberately, so that the SQL it writes is the SQL you would have written yourself.
