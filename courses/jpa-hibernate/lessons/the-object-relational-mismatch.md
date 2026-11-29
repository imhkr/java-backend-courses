# The Object-Relational Mismatch

A library app starts with a Java model: a `Member` has loans, each `Loan` refers to a `Book`, and a book can have several authors. The team can follow those references naturally in code.

Then the team designs the database. A loan row needs a `member_id` foreign key, and the book-author relationship needs a join table. Those details do not look like the Java fields that first suggested the model.

Other questions appear quickly. Should two `Book` instances with the same ISBN count as equal? How should an `Item` superclass and its `Book` and `Dvd` subclasses fit into tables? And how many queries should run when code walks from members to loans to books?

These differences do not mean either model is wrong. Java objects and relational tables serve different purposes, so mapping between them involves choices and trade-offs.

Recognising the gaps helps explain why ORM mappings have rules such as `mappedBy`, and why an object-oriented model does not automatically produce a good database design.

**The object-relational mismatch is the set of differences between an in-memory object model and a relational data model that an ORM must map through explicit choices.**

## Why the two models pull apart

Objects combine state with references to other objects. A relational database stores values in rows and connects rows through keys. Those shapes overlap, but they are not the same.

```mermaid
flowchart LR
    O["Java object graph"] --> M["ORM mapping choices"]
    M --> R["Relational tables"]
    O -. "references and collections" .-> R
```

The mapping translates object references and collections into rows, columns, keys, and sometimes extra tables.

A few differences show up repeatedly:

- **Granularity:** Java can use small value types; tables often store their values in columns on a larger row.
- **Identity:** Java reference identity, Java equality, and a database primary key are different ideas.
- **Associations:** Java represents links with references and collections; tables represent them with foreign keys or join tables.
- **Inheritance:** Java has class hierarchies; relational schemas need a chosen table layout.
- **Navigation:** Java code can walk a graph one step at a time; database queries work best when they describe the needed data together.

JPA gives you standard mapping concepts for these gaps. Hibernate implements JPA and adds provider-specific features. Neither makes the underlying differences disappear.

## Granularity and identity

A Java model may use a small `Address` type for billing and shipping addresses. The database can still store both addresses in the customer row rather than creating a separate table for each one. In JPA, an embeddable represents such a value without having its own entity identity.

```java
package com.example.library;

import jakarta.persistence.Embeddable;

@Embeddable
public class Address {

    private String street;
    private String city;
    private String zip;

    protected Address() {
    }

    public Address(String street, String city, String zip) {
        this.street = street;
        this.city = city;
        this.zip = zip;
    }
}
```

The customer can embed that value twice and give each set of columns its own names:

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
        @AttributeOverride(name = "city", column = @Column(name = "billing_city")),
        @AttributeOverride(name = "zip", column = @Column(name = "billing_zip"))
    })
    private Address billingAddress;

    @Embedded
    @AttributeOverrides({
        @AttributeOverride(name = "street", column = @Column(name = "shipping_street")),
        @AttributeOverride(name = "city", column = @Column(name = "shipping_city")),
        @AttributeOverride(name = "zip", column = @Column(name = "shipping_zip"))
    })
    private Address shippingAddress;

    protected Customer() {
    }
}
```

The `Address` class gives Java a useful type boundary; its fields are stored as columns on the customer row. That is one way ORM reconciles a finer-grained object model with a coarser table design.

Identity is another gap. In Java, `a == b` asks whether two references point to the same object. `a.equals(b)` follows the class’s equality rule. A database primary key identifies a row. Two Java objects can therefore represent the same database row without being the same instance.

Within one persistence context, JPA ensures that loading a particular entity type and primary key returns the same managed instance. A new persistence context can load the same row into a different Java object. For example, two `find` calls in one context can return the same `Book` instance:

```java
package com.example.library;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;

public class IdentityDemo {

    public static boolean findsSameInstance(EntityManagerFactory factory) {
        EntityManager entityManager = factory.createEntityManager();
        try {
            entityManager.getTransaction().begin();

            Book first = entityManager.find(Book.class, 1L);
            Book second = entityManager.find(Book.class, 1L);

            entityManager.getTransaction().commit();
            return first == second;
        } finally {
            entityManager.close();
        }
    }
}
```

This identity guarantee applies within a persistence context, not across all application code. Equality rules still matter when entities are compared across contexts or placed in collections that use `equals` and `hashCode`. Generated identifiers need particular care because a new entity may not have an identifier yet. The right equality strategy depends on the entity and is not solved by the mapping alone.

## Associations and ownership

In the Java model, a loan can refer to its member, and a member can hold a collection of loans. In a common relational design, the `loan` table stores `member_id`. The foreign key is on the many side of that relationship.

A bidirectional JPA association has an owning side: the side whose mapping controls the database relationship. The other side uses `mappedBy` to refer to the owning field. In this example, `Loan.member` owns the association. Updating only `Member.loans` does not set the foreign key.

```mermaid
flowchart LR
    M["Member object"] -->|"inverse collection"| L["Loan object"]
    L -->|"owning member reference"| M
    TL["loan table"] -->|"member_id foreign key"| TM["member table"]
```

The object model has references in both directions, but the database stores the relationship through one foreign key, written by the owning side.

Here are the entity mappings for that relationship. `Book` is the entity used by `Loan` and is defined in the next section.

```java
package com.example.library;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.OneToMany;
import java.util.ArrayList;
import java.util.List;

@Entity
public class Member {

    @Id
    @GeneratedValue
    private Long id;

    private String name;

    @OneToMany(mappedBy = "member")
    private List<Loan> loans = new ArrayList<>();

    protected Member() {
    }

    public void borrow(Loan loan) {
        loans.add(loan);
        loan.assignMember(this);
    }
}
```

```java
package com.example.library;

import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;

@Entity
public class Loan {

    @Id
    @GeneratedValue
    private Long id;

    @ManyToOne(fetch = FetchType.LAZY)
    @JoinColumn(name = "member_id")
    private Member member;

    @ManyToOne(fetch = FetchType.LAZY)
    @JoinColumn(name = "book_id")
    private Book book;

    protected Loan() {
    }

    void assignMember(Member member) {
        this.member = member;
    }
}
```

Calling `borrow` updates both Java references, but only `Loan.member` determines the `member_id` value. Keeping both sides in sync is the application’s responsibility.

A many-to-many association brings another shape difference. A Java `Set<Author>` can become a `book_author` join table with foreign keys to both tables. If that link later needs its own attributes—such as an author’s role for a particular book—the link usually needs its own entity rather than an anonymous join table.

## Inheritance and navigation

Java lets code refer to a superclass and work with subclass instances. A relational schema has no single required representation for that hierarchy. JPA supports strategies with different query and schema trade-offs.

This example uses single-table inheritance: a shared table holds fields for the base class and its subclasses, with a discriminator value identifying the concrete type.

```java
package com.example.library;

import jakarta.persistence.DiscriminatorColumn;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.Inheritance;
import jakarta.persistence.InheritanceType;

@Entity
@Inheritance(strategy = InheritanceType.SINGLE_TABLE)
@DiscriminatorColumn(name = "item_kind")
public abstract class Item {

    @Id
    @GeneratedValue
    private Long id;

    private String title;

    protected Item() {
    }
}
```

```java
package com.example.library;

import jakarta.persistence.DiscriminatorValue;
import jakarta.persistence.Entity;

@Entity
@DiscriminatorValue("BOOK")
public class Book extends Item {

    private String isbn;

    protected Book() {
    }
}
```

A `Dvd` could be another subclass with a different discriminator value. The single table can contain subclass-specific columns, which may be nullable for rows of other types. Other strategies use multiple tables and therefore make different trade-offs.

Navigation creates a separate mismatch. In Java, getting a loan’s book is one field access once the data is in memory. With a lazy association, accessing it may require a database query. Walking a collection and then following several associations can produce many queries.

```mermaid
sequenceDiagram
    participant App as Application
    participant ORM as ORM
    participant DB as Database
    App->>ORM: Load members
    ORM->>DB: Select members
    DB-->>ORM: Member rows
    loop For each member
        App->>ORM: Access loans
        ORM->>DB: Select loans for member
        DB-->>ORM: Loan rows
    end
    loop For each loan
        App->>ORM: Access book
        ORM->>DB: Select book
        DB-->>ORM: Book row
    end
```

When lazy access triggers queries inside loops, query count can grow with the number of members and loans.

For a particular use case, a fetch join, entity graph, batch fetching, or a DTO query can change what data is loaded and how many queries are needed. The important point here is not to choose one technique in advance; it is to remember that following an object graph can involve database work. Check the SQL and query count for the operation you actually run.

## What the Object-Relational Mismatch Is NOT

### It is not a flaw in Java or SQL

Both models are useful for their own jobs. A mismatch appears because they organise data differently, not because one model is defective.

### It is not a problem that annotations can make invisible

A mapping still makes decisions about keys, tables, and loading behaviour. If a relationship is mapped incorrectly, the result can be a missing foreign key or unexpected SQL.

### It is not a reason to map every object directly to a table

Some Java types are better represented as embedded values or not persisted at all. A useful model starts from the application’s needs and the database’s constraints, then chooses mappings that fit both.

## Putting it All Together

The same library can be described as Java objects and as relational tables, but the descriptions answer different questions. Objects emphasise types, identity, references, and navigation. Tables emphasise rows, keys, columns, and queries.

JPA gives names to common mapping decisions: embeddables for value types, persistence-context identity for managed entities, owning sides for bidirectional relationships, and inheritance strategies for class hierarchies. These tools help you express the mapping; they do not remove the need to understand it.

As you build an application, trace a mapping back to the difference it addresses. Ask where the foreign key lives, which object identity means, and what SQL an operation will run. That gives you a practical way to understand why the mapping has its rules—and when a different design would be clearer.
