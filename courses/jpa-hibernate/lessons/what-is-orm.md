# What is ORM?

You need to load a customer from the database. With plain JDBC you write a `select`, bind a parameter, run it, walk the result set, and copy each column into a Java object, one line per column.

Next week someone adds a phone number to the customer. You edit the `select`, the `insert`, the `update` and the copying code. You miss one, and the new field is silently `null` on one screen.

With an object-relational mapper, you add a field to one class. The tool already knows how that class relates to its table, so it builds the statements from that description.

You still have a relational database and it still runs SQL. What you stop doing is translating between rows and objects by hand.

**ORM (object-relational mapping) is a technique in which you declare how classes map to tables, and a library moves data between objects and rows for you.**

## The Translation You Do by Hand

Java programs work with objects that hold references to other objects. Relational databases work with tables, rows and foreign keys. Something has to convert one into the other.

With JDBC, that something is you.

```java
package com.example.shop;

import java.sql.SQLException;
import java.util.Optional;
import javax.sql.DataSource;

public class JdbcCustomerDao {

    public record Customer(Long id, String name, String email) {}

    private final DataSource dataSource;

    public JdbcCustomerDao(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public Optional<Customer> findById(long id) throws SQLException {
        var sql = "select id, name, email from customer where id = ?";
        try (var connection = dataSource.getConnection();
             var statement = connection.prepareStatement(sql)) {
            statement.setLong(1, id);
            try (var rows = statement.executeQuery()) {
                if (!rows.next()) {
                    return Optional.empty();
                }
                return Optional.of(new Customer(
                        rows.getLong("id"),
                        rows.getString("name"),
                        rows.getString("email")));
            }
        }
    }
}
```

(`javax.sql` is part of the JDK itself, so it keeps its `javax` name. The Jakarta packages are a different thing.)

Nothing here is hard. It is just repetitive, and the repetition grows with every table and every operation. The column names are strings, so the compiler cannot tell you that one is misspelled.

Spring's `JdbcClient` removes much of the ceremony around connections and statements, and for many applications that is enough. You still write each SQL statement and decide when to run it.

```mermaid
flowchart TD
    A["Java object"] --> B["Write SQL string"]
    B --> C["Bind parameters"]
    C --> D["Execute query"]
    D --> E["Read each column by name"]
    E --> F["Copy values into new object"]
```

This flowchart shows the manual steps JDBC requires to turn a row into an object, each of which you write and maintain yourself.

## What an ORM Does

An ORM starts from a description of the mapping. In Java, you usually write it as annotations on a class. A class mapped this way is called an entity.

```java
package com.example.shop;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;

@Entity
public class Customer {

    @Id
    @GeneratedValue
    private Long id;

    private String name;

    @Column(unique = true)
    private String email;

    protected Customer() {
        // required by the persistence provider
    }

    public Customer(String name, String email) {
        this.name = name;
        this.email = email;
    }

    public Long getId() {
        return id;
    }

    public String getName() {
        return name;
    }

    public String getEmail() {
        return email;
    }

    public void changeEmail(String email) {
        this.email = email;
    }
}
```

Read it as a table description. `@Entity` says instances are stored in the database. `@Id` marks the primary key, which every entity needs, and `@GeneratedValue` says you do not assign it yourself. The other fields become columns without any annotation.

| Java | Database |
|---|---|
| entity class | table |
| field | column |
| object | row |
| `@Id` field | primary key |
| reference to another entity | foreign key |

The table is a good first approximation. It stops being exact when you reach inheritance, collections and value objects, which later lessons cover.

### Where Hibernate fits

The annotations above come from Jakarta Persistence (JPA), which is a specification: a set of interfaces and rules. Hibernate ORM is a library that implements it and does the actual work. The next lesson separates these names, along with Spring Data JPA.

```mermaid
flowchart TD
    A["Your code and entities"] --> B["Jakarta Persistence API"]
    B --> C["Hibernate ORM"]
    C --> D["JDBC driver"]
    D --> E["Relational database"]
```

The diagram shows that an ORM sits on top of JDBC and does not replace it. Everything Hibernate does ends up as SQL sent through the same driver you would use yourself.

## Seeing It Work

A small Spring Boot application needs two dependencies. The versions come from the Spring Boot parent.

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-data-jpa</artifactId>
</dependency>
<dependency>
    <groupId>com.h2database</groupId>
    <artifactId>h2</artifactId>
    <scope>runtime</scope>
</dependency>
```

H2 is an in-memory database, handy for trying things out. The configuration tells Hibernate to create the tables at startup and to log the SQL it runs.

```yaml
spring:
  jpa:
    hibernate:
      ddl-auto: create-drop   # for experiments only
    open-in-view: false
logging:
  level:
    org.hibernate.SQL: debug
```

Now a service that saves, reads and changes a customer. `EntityManager` is the JPA object you use to talk to the database.

```java
package com.example.shop;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class CustomerService {

    private final EntityManager entityManager;

    public CustomerService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public Long register(String name, String email) {
        var customer = new Customer(name, email);
        entityManager.persist(customer);
        return customer.getId();
    }

    @Transactional
    public void changeEmail(Long id, String newEmail) {
        Customer customer = entityManager.find(Customer.class, id);
        if (customer == null) {
            throw new IllegalArgumentException("No customer " + id);
        }
        customer.changeEmail(newEmail);
        // no save or update call
    }
}
```

```java
package com.example.shop;

import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class ShopApplication {

    public static void main(String[] args) {
        SpringApplication.run(ShopApplication.class, args);
    }

    @Bean
    ApplicationRunner demo(CustomerService customers) {
        return args -> {
            Long id = customers.register("Ana", "ana@example.com");
            customers.changeEmail(id, "ana@new.example.com");
        };
    }
}
```

In the log you will see roughly this, after the statements that create the table and sequence. Aliases and id handling depend on versions and database.

```text
select next value for customer_seq
insert into customer (email,name,id) values (?,?,?)
select c1_0.id,c1_0.email,c1_0.name from customer c1_0 where c1_0.id=?
update customer set email=?,name=? where id=?
```

The `update` is the interesting line. You never asked for it. Hibernate remembered what the customer looked like when it loaded it, noticed at commit time that the email had changed, and wrote the change. This is called dirty checking.

### The persistence context

Dirty checking works because Hibernate keeps track of the entities it has loaded or saved during a unit of work. That tracked set is the persistence context.

```mermaid
sequenceDiagram
    participant S as CustomerService
    participant H as Hibernate
    participant D as Database
    S->>H: find(Customer, id)
    H->>D: select
    D-->>H: row
    H-->>S: managed object
    S->>S: changeEmail()
    S->>H: transaction commits
    H->>D: update
```

The sequence shows that changing the object sends nothing to the database by itself. The SQL goes out when Hibernate synchronizes the context with the database, usually at commit.

This is the part that surprises people coming from JDBC. A setter call on a managed entity is a pending database write. A setter call on an object Hibernate is not tracking is only a setter call.

## What You Gain and What You Give Up

An ORM earns its place when your application loads objects, changes them and saves them again.

- CRUD statements are generated and stay in step with your classes
- related objects can be reached by following references
- within one persistence context, loading the same row twice gives you the same object
- queries are written against entity and field names, and the SQL dialect is handled for you

The price is that SQL now happens at a distance. A harmless-looking getter may run a query. A loop may run hundreds. You have to read the SQL log to know what your code costs, and you have to understand the persistence context to predict when writes happen.

Some work fits badly. A report that joins six tables and aggregates millions of rows is clearer as SQL. A bulk update of every row should be one statement, not a loop that loads and modifies objects. JPA lets you run both JPQL bulk statements and native SQL for these cases.

| Situation | Usually a good fit |
|---|---|
| edit a few related records in a transaction | ORM |
| reporting and analytics queries | SQL |
| change huge numbers of rows at once | SQL or bulk JPQL |
| read-only list for one screen | query returning a DTO |

## What ORM Is NOT

### It is not a way to avoid learning SQL

Hibernate writes SQL; it does not decide whether that SQL is a good idea. You need to read it, spot a missing index or an extra query, and know what you would have written yourself.

### It is not a database

An ORM stores nothing. Your data, constraints and indexes live in the database, and other programs can change it behind Hibernate's back. Keep important rules, such as uniqueness, enforced in the schema.

### It is not portable by magic

Dialects hide many differences between databases. Native queries, locking behaviour, column types and performance still differ. Test against the database you run in production, not only H2.

### It is not automatically slower than JDBC

There is overhead in mapping and tracking objects. In many slow applications the larger cost is the SQL being requested: too many statements or far more data than needed. Both are yours to fix, and measuring tells you which you have.

## Putting It All Together

Day to day, using an ORM looks like this. You model an entity, load it inside a transaction, call methods that change it, and let the commit write the result. You write queries when you need to find things, and you keep the SQL log on while developing so you can see what actually runs.

You also mix approaches without guilt. The same application can use entities for order processing, `JdbcClient` for a dashboard query, and a bulk statement for a nightly cleanup. Choose per use case.

Be careful with that mix inside a single transaction. SQL that changes rows directly does not update objects already held in the persistence context, so you can read stale values from memory. Run bulk statements separately, or clear the context afterwards, which a later lesson explains.

A practical first habit: for each feature, predict how many statements it should run, then check the log. When the prediction is wrong, you have learned something about the mapping before your users did.
