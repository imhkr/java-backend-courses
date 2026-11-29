# The Object-Relational Mismatch

A team models a library system in Java first. `Member` has a `List<Loan>`. `Loan` points to a `Book`. `Book` has a set of `Author` objects, and each `Author` has a list of books. There is an abstract `Item` class with `Book` and `Dvd` subclasses. In the IDE it looks clean and obvious.

Then they write the schema. The list of loans becomes a foreign key on the `loan` table pointing back to `member`, so the arrow flips direction. The book-author link needs a third table that does not exist in the Java model at all. The `Item` hierarchy has no natural shape in SQL, and three different designs look reasonable.

Equality turns out to be ambiguous too. Two `Book` objects with the same ISBN are `!=` in Java but describe one row. A `Member` whose email is changed in memory is still the same member in the database, because the primary key did not change.

None of this is a bug in Java or SQL. The two models were designed for different jobs, and they disagree on several basic questions. This disagreement has a name, the object-relational impedance mismatch, and every feature in JPA exists to bridge one part of it.

Knowing the specific gaps makes the rest of this course easier. When you meet `@JoinTable`, `@Inheritance`, `mappedBy`, or `equals` advice for entities, you will recognise which gap each one is patching.

## The problem in one sentence

**The object-relational mismatch is the set of structural differences between an object graph in memory and a set of related tables, which forces every mapping to make choices that neither side can express alone.**

```mermaid
flowchart LR
    subgraph Objects
        M[Member] -->|List of Loan| L[Loan]
        L -->|book| B[Book]
        B -->|Set of Author| A[Author]
        A -->|List of Book| B
        I[Item abstract] --> B
        I --> D[Dvd]
    end
    subgraph Tables
        TM[(member)]
        TL[(loan<br/>member_id FK<br/>book_id FK)]
        TB[(book)]
        TBA[(book_author<br/>join table)]
        TA[(author)]
        TL --> TM
        TL --> TB
        TBA --> TB
        TBA --> TA
    end
    Objects -.mapping decisions.-> Tables
```

The object side uses references and collections that point in both directions, while the table side uses only foreign keys that point one way, plus an extra join table that has no class of its own.

The mismatch is usually described in five parts. We will go through each with the SQL and the Java side by side.

## Granularity: more classes than tables

Objects are cheap, so good Java models have many small types: `Money`, `EmailAddress`, `Address`, `DateRange`. Tables are coarser. Nobody wants a separate `address` table joined on every customer read just because `Address` is its own class.

```sql
CREATE TABLE customer (
    id              BIGINT PRIMARY KEY,
    name            VARCHAR(100) NOT NULL,
    billing_street  VARCHAR(200),
    billing_city    VARCHAR(100),
    billing_zip     VARCHAR(20),
    shipping_street VARCHAR(200),
    shipping_city   VARCHAR(100),
    shipping_zip    VARCHAR(20)
);
```

In raw JDBC you split those six columns into two objects by hand, and get the prefix wrong at least once. JPA solves it with embeddables, and Jakarta Persistence 3.2 lets a record be the embeddable:

```java
package com.example.library;

import jakarta.persistence.Embeddable;

@Embeddable
public record Address(String street, String city, String zip) {}
```

```java
package com.example.library;

import jakarta.persistence.AttributeOverride;
import jakarta.persistence.AttributeOverrides;
import jakarta.persistence.Column;
import jakarta.persistence.Embedded;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;

@Entity
public class Customer {

    @Id
    private Long id;

    private String name;

    @Embedded
    @AttributeOverrides({
        @AttributeOverride(name = "street", column = @Column(name = "billing_street")),
        @AttributeOverride(name = "city",   column = @Column(name = "billing_city")),
        @AttributeOverride(name = "zip",    column = @Column(name = "billing_zip"))
    })
    private Address billing;

    @Embedded
    @AttributeOverrides({
        @AttributeOverride(name = "street", column = @Column(name = "shipping_street")),
        @AttributeOverride(name = "city",   column = @Column(name = "shipping_city")),
        @AttributeOverride(name = "zip",    column = @Column(name = "shipping_zip"))
    })
    private Address shipping;

    protected Customer() {}
}
```

One row, three Java objects. The embeddable has no identity of its own; it lives and dies with the customer row.

## Identity: three meanings of "the same"

Java has two notions of sameness. `a == b` asks whether two references point to one object. `a.equals(b)` asks whether two objects are equal by whatever rule the class defines. The database has a third: two rows are the same if they have the same primary key.

These three can disagree. Load customer 7 with JDBC twice and you get two objects that are `!=` and, without an `equals` override, also not equal, even though they describe one row. Change one and the other goes stale.

JPA closes part of this gap with a guarantee: **within one persistence context, a given primary key maps to exactly one Java instance.**

```java
package com.example.library;

import jakarta.persistence.EntityManagerFactory;

public class IdentityDemo {

    static void show(EntityManagerFactory emf) {
        emf.runInTransaction(em -> {
            var a = em.find(Customer.class, 7L);
            var b = em.find(Customer.class, 7L);
            System.out.println("same instance: " + (a == b));
        });

        var first = emf.callInTransaction(em -> em.find(Customer.class, 7L));
        var second = emf.callInTransaction(em -> em.find(Customer.class, 7L));
        System.out.println("across contexts: " + (first == second));
    }
}
```

```text
select c1_0.id, c1_0.billing_city, ... from customer c1_0 where c1_0.id=?
same instance: true
select c1_0.id, c1_0.billing_city, ... from customer c1_0 where c1_0.id=?
select c1_0.id, c1_0.billing_city, ... from customer c1_0 where c1_0.id=?
across contexts: false
```

The first transaction issued one `select` for two `find` calls; the second lookup came from the persistence context. Across two transactions you get two instances, so `equals` and `hashCode` still matter as soon as entities live in a `HashSet` or cross a transaction boundary.

> **Warning:** Do not base `equals`/`hashCode` on a generated `@Id` without care. A new entity has `id == null` until it is persisted, so its hash code changes after `persist`, and a `HashSet` containing it can no longer find it. Later lessons cover the safe patterns: a natural key, or id-based equality with a constant `hashCode`.

## Associations: references versus foreign keys

A Java reference is directional. `Loan.book` lets you get from a loan to its book. To go from a book to its loans you need a second field, `Book.loans`, and keeping the two in sync is your job.

A foreign key has no direction in the sense that matters for queries. `loan.book_id` lets you join either way. And the key always lives on the "many" side: a `List<Loan>` on `Member` is stored as a column on `loan`, not on `member`.

This is why JPA has the idea of an **owning side**. Exactly one side of a bidirectional association controls the foreign key column. The other side is marked with `mappedBy` and is read-only from the database's point of view.

Both classes are package-private, so they can share one source file. In a real project, give each entity its own file.

```java
// Member.java (also contains Loan)
package com.example.library;

import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.OneToMany;
import java.util.ArrayList;
import java.util.List;

@Entity
class Member {

    @Id @GeneratedValue
    private Long id;

    private String name;

    @OneToMany(mappedBy = "member")
    private List<Loan> loans = new ArrayList<>();

    protected Member() {}

    Member(String name) { this.name = name; }

    String getName() { return name; }

    List<Loan> getLoans() { return loans; }

    void borrow(Loan loan) {
        loans.add(loan);
        loan.assignTo(this);   // keep both sides in sync
    }
}

@Entity
class Loan {

    @Id @GeneratedValue
    private Long id;

    @ManyToOne(fetch = FetchType.LAZY)
    @JoinColumn(name = "member_id")
    private Member member;     // owning side: writes loan.member_id

    @ManyToOne(fetch = FetchType.LAZY)
    @JoinColumn(name = "book_id")
    private Book book;         // Book is defined in the inheritance section below

    protected Loan() {}

    Loan(Book book) { this.book = book; }

    void assignTo(Member member) { this.member = member; }

    Book getBook() { return book; }
}
```

If you only call `member.getLoans().add(loan)` and never set `loan.member`, Hibernate writes `member_id = null`. The collection on the inverse side is ignored when generating SQL. This surprises nearly everyone once.

Many-to-many is the sharper case. Java holds `Set<Author>` on `Book`. SQL needs a `book_author` table with two foreign keys. That table has no class unless the link itself carries data, such as an author's role on a book, in which case you promote it to a real entity.

```sql
CREATE TABLE book_author (
    book_id   BIGINT NOT NULL REFERENCES book(id),
    author_id BIGINT NOT NULL REFERENCES author(id),
    PRIMARY KEY (book_id, author_id)
);
```

## Inheritance: no "extends" in SQL

Java has `abstract class Item` with `Book` and `Dvd` subclasses, and you can write `List<Item>` and query polymorphically. Standard SQL has no table inheritance. You must pick a shape, and each one trades something.

**Single table**
One `item` table with all columns of all subclasses plus a discriminator column. Fast polymorphic queries, no joins, but subclass-specific columns must be nullable, which weakens constraints.

**Joined**
An `item` table for shared columns and one table per subclass joined by primary key. Normalised and constraint-friendly, but every polymorphic read joins several tables.

**Table per class**
One full table per concrete subclass, no shared table. Simple per-type reads, but a query over `Item` needs a `union` across all subclass tables.

```java
// Item.java (also contains Book and Dvd, all package-private)
package com.example.library;

import jakarta.persistence.DiscriminatorColumn;
import jakarta.persistence.DiscriminatorValue;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.Inheritance;
import jakarta.persistence.InheritanceType;

@Entity
@Inheritance(strategy = InheritanceType.SINGLE_TABLE)
@DiscriminatorColumn(name = "kind")
abstract class Item {
    @Id @GeneratedValue
    private Long id;
    private String title;

    String getTitle() { return title; }
}

@Entity
@DiscriminatorValue("BOOK")
class Book extends Item {
    private String isbn;
}

@Entity
@DiscriminatorValue("DVD")
class Dvd extends Item {
    private int runtimeMinutes;
}
```

A polymorphic JPQL query `select i from Item i where i.title like :t` becomes:

```text
select i1_0.id, i1_0.kind, i1_0.title, i1_0.isbn, i1_0.runtime_minutes
from item i1_0
where i1_0.title like ?
```

Hibernate reads `kind` and instantiates the right subclass for each row. Switch to `JOINED` and the same JPQL produces left joins to `book` and `dvd`. Your Java code does not change, but the query plan does.

> **Tip:** Before reaching for inheritance, ask whether the subtypes differ in behaviour or only in a few fields. Many "hierarchies" are better modelled as one entity with an enum and an embeddable, which avoids the mapping choice entirely.

## Navigation: walking a graph versus asking a question

This is the part of the mismatch that costs the most in production. In Java you navigate one hop at a time:

```java
for (Member m : members) {
    for (Loan loan : m.getLoans()) {
        System.out.println(m.getName() + " -> " + loan.getBook().getTitle());
    }
}
```

Each hop is free in memory. Against a database, each hop that is not already loaded is a round trip. With lazy associations, this loop over 50 members runs one query for members, 50 for loans, and one per loan for books.

SQL wants the whole question at once:

```sql
SELECT m.name, b.title
FROM member m
JOIN loan l ON l.member_id = m.id
JOIN item b ON b.id = l.book_id AND b.kind = 'BOOK';
```

JPA gives you ways to say "load this graph in one go": `join fetch` in JPQL, entity graphs, and batch fetching. The mismatch does not go away; you choose per use case how much of the graph to pull up front.

```java
var members = em.createQuery("""
        select distinct m from Member m
        join fetch m.loans l
        join fetch l.book
        where m.name like :prefix
        """, Member.class)
    .setParameter("prefix", "A%")
    .getResultList();
```

> **Interview:** Asked to explain the N+1 problem, connect it to the navigation mismatch: object code walks references one at a time, and lazy loading turns each walk into a query. Then give the fixes (fetch join, entity graph, batch size, or a DTO projection) and say how you would detect it, for example by counting statements in a test with Hibernate statistics.

## Types and nulls: smaller gaps that still bite

A few more differences show up daily.

**Nullability**
A Java `int` cannot be null; a nullable `INTEGER` column can. Map nullable columns to wrapper types or you will get an exception or a silent zero when a row has `NULL`.

**Strings and lengths**
`String` has no length limit; `VARCHAR(100)` does. The database rejects the insert at flush time, not when you call the setter, so the stack trace points at commit.

**Time**
`Instant`, `LocalDateTime`, and `OffsetDateTime` map to different column types and time-zone rules per database. Jakarta Persistence 3.2 supports `Instant` directly, but you still need to decide what the column means.

**Enums**
`@Enumerated(EnumType.ORDINAL)`, the default, stores the position, so reordering constants silently corrupts data. Prefer `EnumType.STRING`.

> **Note:** Validation annotations such as `@NotNull` and `@Size` from Jakarta Validation check the object; `@Column(nullable = false, length = 100)` describes the column for schema generation. They are separate layers and you usually want both, with the real schema managed by migrations.

## What the mismatch is not

It is not a reason to avoid relational databases or ORMs. The gaps are well understood, and JPA has a standard answer for each: embeddables for granularity, the persistence context for identity, owning sides and join tables for associations, inheritance strategies for hierarchies, and fetch plans for navigation.

It is also not something an ORM can fully hide. Every annotation in this lesson is a decision about the database, written in Java. When the decision is wrong, the symptom is a slow query, a null foreign key, or a duplicated row, not a compiler error.

## Summary

Objects and tables disagree on granularity, identity, associations, inheritance, and navigation, with smaller disagreements about types and nulls. Raw JDBC leaves you to reconcile each gap by hand in every repository. JPA gives each gap a named, declarative answer, so the reconciliation lives in mapping annotations instead of scattered copying code.

Those answers still require choices: which side owns a foreign key, which inheritance strategy fits your queries, how much of a graph to fetch at once. The rest of this course works through each of these choices in depth. Whenever a mapping feels arbitrary, trace it back to the gap it bridges, and the reason for its rules usually becomes clear.
