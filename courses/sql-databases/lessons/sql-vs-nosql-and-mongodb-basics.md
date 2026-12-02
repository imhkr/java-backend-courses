# SQL vs NoSQL and MongoDB Basics

At checkout, a Java service saves an order with two lines: two desk lamps at 1,299 cents each and one bulb at 499 cents. The customer opens the order page a week later. It must still show the names and prices agreed at checkout, even if the catalog has changed.

In PostgreSQL, the team stores the order and its lines in separate tables. A join combines matching rows from those tables when the service reads the order. The join works. The question is whether separate rows are the most useful shape for a record that the application almost always creates and reads as one unit.

The team tries a different shape in MongoDB: one document, a named-field record that can contain arrays and nested records. It puts the purchased lines inside the order document. One write saves the receipt, and one read returns it. The tradeoff appears when finance asks for totals by product across all orders: the service now has to work across arrays instead of starting from a table of lines.

SQL is the language PostgreSQL uses to define and query relational tables. NoSQL is an umbrella term for databases built around other data models, including key-value, graph, and document databases. MongoDB is one member of that group; its tradeoffs are not rules for every NoSQL database.

**MongoDB is a document database that stores records in collections and lets you query and update named fields, including fields inside nested objects and arrays.**

## Start With the Read and the Rule

A relational database stores rows in tables. A primary key identifies a row. A single-column foreign key requires a non-null value to match a key in the referenced table, which can be the same table. A separate `NOT NULL` constraint requires a value. PostgreSQL can use those rules to prevent a line from referring to an order that does not exist. A MongoDB collection is a named group of documents. Inside a document, you can embed a value, meaning store it directly inside its owner, or store a reference, meaning keep an identifier that your application can use to find another document.

Decide what owns the fact before you choose how to store it. The receipt owns the name and unit price agreed at checkout. Those values are historical snapshots, not copies to keep in sync with the catalog. Current stock, on the other hand, belongs to inventory and can be changed by many checkouts. Embedding a purchased price makes sense; embedding the stock count and treating it as authoritative does not.

```mermaid
flowchart TD
    A["Checkout data"] --> B["Purchased lines"]
    A --> C["Current stock"]
    B --> D["Order document"]
    C --> E["Inventory record"]
```
1. **Checkout data** includes both what the customer bought and what remains available; those facts have different owners.
2. **Purchased lines** contain the agreed names, quantities, and prices. Store them inside the **Order document** because the receipt owns and reads them together.
3. **Current stock** changes across many checkouts. Keep it in the **Inventory record** so all checkouts consult the same authoritative value.

Here is the relational version of the receipt. It embeds nothing: the database stores each line as a row and checks that the parent order exists. It still captures the historical price on the line rather than joining to the current catalog price.

```sql
CREATE TABLE orders (
    id text PRIMARY KEY,
    customer_id text NOT NULL,
    created_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('PLACED', 'SHIPPED'))
);

CREATE TABLE order_lines (
    order_id text NOT NULL REFERENCES orders (id),
    line_no integer NOT NULL CHECK (line_no > 0),
    sku text NOT NULL,
    display_name text NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    unit_price_cents bigint NOT NULL CHECK (unit_price_cents >= 0),
    PRIMARY KEY (order_id, line_no)
);

SELECT orders.id, orders.status, order_lines.line_no, order_lines.sku,
       order_lines.display_name, order_lines.quantity, order_lines.unit_price_cents
FROM orders
JOIN order_lines ON order_lines.order_id = orders.id
WHERE orders.id = 'ord-1042'
ORDER BY order_lines.line_no;
```

The Java service groups these result rows into one receipt. To save the header and lines as a unit, it uses a transaction: either all the writes take effect or none do. This design also makes it easy to query lines across orders. The foreign key prevents orphan lines, but it does not require each order to have at least one line; that is a separate rule.

In the document model, one order is the unit you insert and read. The example caps an order at 100 lines. That bound matters: “these values belong together” is not enough to justify embedding if their number can grow for years or if readers usually need only a small fraction of them.

**Key points**
- Embed data that has the same owner, lifetime, and common read path.
- Preserve historical facts even when their current catalog equivalents change.
- Prefer relational tables when rules and queries regularly cross record boundaries.

## Write and Read a Receipt in Java

Add the MongoDB starter to a Spring Boot project whose dependency management is set to `4.2.0`. The starter brings in Spring Data MongoDB and the synchronous MongoDB Java driver. The driver is the library that communicates with the database server; Spring Data maps your Java records to documents and back.

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-data-mongodb</artifactId>
</dependency>
```

For local development, start with an unauthenticated MongoDB server listening on `localhost:27017`. That assumption is for a disposable instance bound to the local machine, not a deployed database. Save this configuration as `application.yml`; in deployment, supply `MONGODB_URI` with the appropriate credentials and transport settings.

```yaml
spring:
  mongodb:
    uri: "${MONGODB_URI:mongodb://localhost:27017/shop}"
```

`MongoTemplate` is Spring Data’s entry point for mapped database operations. The example uses it directly so you can see the filter, sort, insert, and update. A filter is the condition that identifies matching documents. An index is a separate ordered structure the server can use to find matching records without scanning the entire collection.

```mermaid
flowchart LR
    A["Checkout caller"] --> B["OrderStore"]
    B --> C["MongoTemplate"]
    C --> D["Java driver"]
    D --> E["orders collection"]
```
1. The **Checkout caller** supplies an order or asks for a receipt.
2. **OrderStore** owns the database commands for this document shape and passes them to **MongoTemplate**.
3. **MongoTemplate** maps Java values and query fields to the document representation and calls the **Java driver**.
4. The **Java driver** sends the operation to MongoDB, where the server reads or changes the **orders collection**.

Save the following as `OrderReceipt.java`. The Java property `id` maps to MongoDB’s `_id` field, the document’s unique identifier in this example’s unsharded collection. The sample ID, `ord-1042`, stays a string. `Instant` maps to a BSON date with millisecond precision. BSON is MongoDB’s binary document format; it carries types such as dates and integers that plain JSON syntax does not distinguish.

```java
package com.example.orders;

import java.time.Instant;
import java.util.List;
import java.util.Objects;

import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.mapping.Document;

@Document("orders")
public record OrderReceipt(
        @Id String id,
        String customerId,
        Instant createdAt,
        Status status,
        List<Line> lines
) {
    public OrderReceipt {
        if (id == null || id.isBlank() || customerId == null || customerId.isBlank()) {
            throw new IllegalArgumentException("Order and customer IDs are required");
        }
        Objects.requireNonNull(createdAt, "createdAt");
        Objects.requireNonNull(status, "status");
        lines = List.copyOf(lines);
        if (lines.isEmpty() || lines.size() > 100) {
            throw new IllegalArgumentException("An order requires 1 to 100 lines");
        }
    }

    public enum Status {
        PLACED, SHIPPED
    }

    public record Line(String sku, String displayName, int quantity, long unitPriceCents) {
        public Line {
            if (sku == null || sku.isBlank() || displayName == null || displayName.isBlank()
                    || quantity < 1 || unitPriceCents < 0) {
                throw new IllegalArgumentException("Invalid order line");
            }
        }
    }
}
```

Save the store as `OrderStore.java`. `insert` is intentional: an existing ID is a conflict, not permission to replace a receipt. For the order-history screen, `newestForCustomer` returns the newest 20 orders with an ID tie-breaker when two timestamps match. Run index creation separately, as shown later; the query definition alone does not create it.

```java
package com.example.orders;

import java.util.List;
import java.util.Optional;

import org.springframework.data.domain.Sort;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.stereotype.Repository;

@Repository
public class OrderStore {
    private final MongoTemplate mongo;

    public OrderStore(MongoTemplate mongo) {
        this.mongo = mongo;
    }

    public OrderReceipt place(OrderReceipt receipt) {
        return mongo.insert(receipt); // Reject an existing order ID.
    }

    public Optional<OrderReceipt> find(String orderId) {
        return Optional.ofNullable(mongo.findById(orderId, OrderReceipt.class));
    }

    public List<OrderReceipt> newestForCustomer(String customerId) {
        Query query = Query.query(Criteria.where("customerId").is(customerId))
                .with(Sort.by(Sort.Direction.DESC, "createdAt", "id"))
                .limit(20);
        return mongo.find(query, OrderReceipt.class);
    }

    public boolean markShipped(String orderId) {
        Query stillPlaced = Query.query(Criteria.where("id").is(orderId)
                .and("status").is(OrderReceipt.Status.PLACED.name()));
        Update ship = Update.update("status", OrderReceipt.Status.SHIPPED.name());
        // Check the old state and change it in one database operation.
        return mongo.updateFirst(stillPlaced, ship, OrderReceipt.class)
                .getMatchedCount() == 1;
    }
}
```

The store does not ship a parcel. It records a state transition, and `false` means no document matched both the ID and the expected state. The caller should not interpret that result as proof the order is missing. It could already be shipped.

**Key points**
- Use `insert` when a duplicate ID must fail rather than replace stored data.
- Keep query limits explicit and add a tie-breaker to sorts used for listings.
- Put the expected prior state in the update filter, not in a separate read.

## Under the Hood

Start with `store.find("ord-1042")`. It looks like a method on an in-memory collection, but the call crosses a network, uses a database index, and reconstructs a Java object. Knowing the steps tells you which part to inspect when a request stalls or a field comes back missing.

```mermaid
sequenceDiagram
    participant S as OrderStore
    participant T as MongoTemplate
    participant D as Java driver
    participant M as MongoDB
    S->>T: findById ord-1042
    T->>T: Map id to _id
    T->>D: Find one receipt
    D->>M: Send BSON find command
    M->>M: Look up key and fetch document if found
    M-->>D: Return BSON reply with first batch
    alt Document found
        D->>D: Decode BSON document
        D-->>T: Return org.bson.Document
        T->>T: Build OrderReceipt
        T-->>S: Return receipt
    else No match
        D-->>T: Return null
        T-->>S: Return null without conversion
    end
```
1. **OrderStore** calls **MongoTemplate** with the ID and the requested `OrderReceipt` type.
2. **MongoTemplate** uses the type’s mapping metadata to choose `orders` and maps the Java ID property to `_id`.
3. **MongoTemplate** requests a matching document from the **Java driver**, supplying the mapped filter.
4. The **Java driver** selects an eligible server, checks out a pooled connection, and sends a BSON `find` command to **MongoDB**.
5. **MongoDB** looks up the key in the `_id` index. If it finds a match, it fetches the document because the key alone does not contain the receipt.
6. **MongoDB** returns a BSON reply containing the first batch of matching documents, which is empty if the key is absent.
7. If a document matches, the **Java driver** decodes it into an `org.bson.Document`, a class that implements `Map<String, Object>`, and returns it to **MongoTemplate**. Otherwise, the driver’s first-result operation returns `null`.
8. If a document was returned, **MongoTemplate** uses `MappingMongoConverter` to construct the `OrderReceipt`, including the embedded line records. If there was no match, it skips conversion.
9. **MongoTemplate** returns the receipt or `null` to **OrderStore**, which turns the result into an `Optional`.

### What Exists Before the Call

At application startup, Boot configures a `com.mongodb.client.MongoClient`, the shared synchronous client, and a `MongoTemplate`. Spring Data uses a `MongoMappingContext` to hold metadata about persistent types. For `OrderReceipt`, this includes the collection name, the identifier property, and the properties that map to stored values. Mapping metadata can also be initialized when a type is first used. None of it creates an application-specific index for your customer and date query.

The client maintains pools of reusable connections to servers. Driver background monitoring tracks server availability and roles. A replica set is a group of MongoDB servers that maintains copies of the same data; its primary accepts writes, and the driver routes reads according to the configured read preference. Having a client bean does not prove a particular operation can reach an eligible server. Do not use successful bean construction as a database readiness check.

### What Runs for Each Call

`MongoTemplate` uses Spring Data’s `QueryMapper` to turn property names into stored field names and to convert query values where needed. This is why the Java history sort can name `id`, while the corresponding shell sort must name `_id`. Similarly, `ord-1042` is not a hexadecimal object ID and remains a string. When you define an identifier convention, stick to it: BSON strings and BSON object IDs are different types, even when their text looks alike.

The driver uses `MongoCollection` for collection operations and codecs to encode and decode BSON. A codec converts values between the wire representation and driver-level Java objects. With the synchronous driver, the calling application thread waits through server selection, connection checkout, and the network round trip. Background monitoring does not make your application call nonblocking.

For this equality lookup on an unsharded collection, the `_id` index provides the lookup path. For the history query, MongoDB instead needs to match `customerId`, order the matching results, and stop at 20. A compound index, an index with multiple ordered fields, can support that shape. A limit by itself does not mean the server processes only 20 documents: without a suitable index, it may have to inspect and sort many candidates before knowing which 20 come first.

On the return path, Spring Data’s `MappingMongoConverter` constructs the Java records from stored fields. On the insert path, it walks the Java values in the other direction to build a document for the driver to encode. Spring Data can add a `_class` type hint to the stored document with its default mapping configuration. The database does not run your Java record constructor; another client can write incompatible values unless server-side rules reject them.

### See It Yourself

With `mongosh` installed and the local server running, first insert receipts through the Java application. Then run the matching filters directly. Under `executionStats`, compare `nReturned`, `totalKeysExamined`, and `totalDocsExamined`. Run the history query before and after creating its index, using enough orders for several customers to make the difference visible. On a tiny collection, do not assume the optimizer will choose the plan you expect.

```bash
mongosh 'mongodb://localhost:27017/shop'
```

```javascript
db.orders.find({ _id: "ord-1042" }).explain("executionStats");

db.orders.find({ customerId: "cus-73" })
  .sort({ createdAt: -1, _id: -1 })
  .limit(20)
  .explain("executionStats");

db.orders.createIndex(
  { customerId: 1, createdAt: -1, _id: -1 },
  { name: "customer_recent_orders" }
);

db.orders.find({ customerId: "cus-73" })
  .sort({ createdAt: -1, _id: -1 })
  .limit(20)
  .explain("executionStats");
```

To follow the same operation from Java, set a breakpoint in `MongoTemplate.findById` and then in `MappingMongoConverter.read`. Inspect the filter at the driver boundary and the incoming document at conversion. The shell explains what the server examined; the breakpoints show what the Java mapping layer sent and what it received.

**Key points**
- Boot builds the client and mapping infrastructure; the caller still pays for each database round trip.
- Java mapping, BSON encoding, and server query planning are separate steps.
- Inspect execution statistics for the actual filter, sort, and limit before judging an index.

## What MongoDB Is NOT

Three shortcuts cause most of the trouble in this example: assuming documents need no schema, assuming one read followed by one write acts as a unit, and assuming that adding machines fixes an expensive query.

```mermaid
flowchart TD
    A["Production change"] --> B["New field shape"]
    A --> C["Two workers try to claim one order"]
    A --> D["Slow history query"]
    B --> E["Compatibility and validation"]
    C --> F["Conditional update"]
    D --> G["Plan and index check"]
```
1. A **Production change** can affect the format of documents, the ordering of writes, or the cost of a read. Each case needs different evidence and a different fix.
2. A **New field shape** needs **Compatibility and validation**: readers must survive the rollout, and writers must not introduce invalid data.
3. If **Two workers try to claim one order**, a **Conditional update** lets the server check that it is still `PLACED` as part of changing its status.
4. A **Slow history query** needs a **Plan and index check** to determine whether the server reads far more entries or documents than it returns.

### Not a Database Without a Schema

A schema is the set of fields, types, and rules readers and writers agree on. MongoDB can store differently shaped documents in one collection, but Java readers still expect compatible data. If a maintenance script writes `lines` as a string, the database call can succeed on an unvalidated collection and the next Java read can fail during mapping.

```javascript
// Wrong on an unvalidated collection: the receipt expects an array of lines.
db.orders.updateOne(
  { _id: "ord-1042" },
  { $set: { lines: "lamp and bulb" } }
);
```

Do not run that update against a receipt you want to keep. For an existing `orders` collection, install a validator as a controlled database change. This initial rule protects the array shape and the 100-line bound; it does not validate every nested field or reproduce all the constructor checks.

```javascript
db.runCommand({
  collMod: "orders",
  validator: {
    $jsonSchema: {
      bsonType: "object",
      required: ["customerId", "createdAt", "status", "lines"],
      properties: {
        customerId: { bsonType: "string" },
        createdAt: { bsonType: "date" },
        status: { enum: ["PLACED", "SHIPPED"] },
        lines: { bsonType: "array", minItems: 1, maxItems: 100 }
      }
    }
  },
  validationLevel: "strict",
  validationAction: "error" // Reject inserts and updates that fail validation.
});
```

Installing a validator does not rewrite old documents. For a field change, deploy readers that understand both shapes. If the existing validator rejects the new shape, make it accept both before switching writers. Then backfill old documents in batches and tighten validation once the old shape is no longer needed. Skip steps only if you have evidence they are unnecessary, such as a verified empty collection. Treat index and validator changes as versioned deployment work rather than running them on every application startup.

### Not a Transaction Around Two Commands

MongoDB writes are atomic at the single-document level: readers do not see an order with half its lines inserted. That guarantee does not make a separate read and write atomic. Two workers can both see `PLACED` before either writes. If both interpret their writes as a successful claim, the same order can be dispatched twice.

```javascript
const receipt = db.orders.findOne({ _id: "ord-1042" });
if (receipt?.status === "PLACED") {
  // Wrong: another worker can change the state after findOne.
  db.orders.updateOne(
    { _id: "ord-1042" },
    { $set: { status: "SHIPPED" } }
  );
}
```

Put the condition on the update itself, as `OrderStore.markShipped` does. With two workers and an order initially in `PLACED`, only the first successful update matches. The second sees no document in the expected state. To demonstrate the same rule in the shell, use a disposable receipt that is still `PLACED` and substitute its ID in both commands. The Java demo leaves `ord-1042` in `SHIPPED`. Starting from `PLACED`, `matchedCount` is `1` on the first call and `0` on the second if nothing else changes the order.

```javascript
db.orders.updateOne(
  { _id: "ord-1042", status: "PLACED" }, // Match the expected prior state.
  { $set: { status: "SHIPPED" } }
);

db.orders.updateOne(
  { _id: "ord-1042", status: "PLACED" },
  { $set: { status: "SHIPPED" } }
);
```

A state update does not include the call to a parcel carrier. A timeout can leave you unsure whether MongoDB applied a write, and a successful database update can be followed by a failed carrier request. Use a stable order ID or operation ID and establish how to reconcile an uncertain result. For an insert retry, a duplicate ID is not enough to declare success: check that the existing receipt belongs to the same request.

MongoDB supports multi-document transactions on replica sets and sharded clusters, not on a standalone development server. A sharded cluster distributes data across server groups. Transactions are useful when a rule really spans multiple documents, but they add coordination and failure cases. If nearly every checkout needs consistent writes across orders, stock, and payment records, compare the full workflow with a relational design rather than choosing MongoDB for the receipt read alone.

### Not an Automatic Scaling Plan

Embedding lines saves extra reads for a receipt. Embedding years of order history in a customer document creates a different problem: it grows without a fixed bound, and many requests can update the same document. MongoDB caps a BSON document at 16 MiB. A frequently updated record can become a bottleneck well before it reaches that cap.

```javascript
// Wrong: this array grows with the customer's entire order history.
db.customers.updateOne(
  { _id: "cus-73" },
  { $push: { orders: { id: "ord-1042", status: "PLACED" } } }
);

// Right: each receipt is a separate document and the history read is bounded.
db.orders.find(
  { customerId: "cus-73" },
  { status: 1, createdAt: 1 } // Return only fields the history summary needs.
).sort({ createdAt: -1, _id: -1 }).limit(20);
```

That projection, the set of fields to return, omits the lines from the result and reduces network and mapping work. It does not make the index cover `status`, which is absent from the index shown earlier. A covered query can be answered from the index alone; this query can still need document fetches. Adding another index is not free either: writes must maintain it, and it consumes storage and cache space.

Under load, a scan and sort can keep a connection checked out longer. Enough slow calls can build a queue of callers waiting for connections, raising request latency even for operations that are usually fast. Compare query execution statistics with application latency and connection checkout waits before increasing the pool. A bigger pool sends more concurrent work to the server; it does not make each query cheaper.

**Key points**
- Flexible document shapes still need compatibility rules and database validation.
- Single-document atomicity protects one command, not a sequence of commands or a carrier call.
- Bound arrays and query results, and measure query cost before adding concurrency.

## Putting It All Together

Use the decision you can explain with one concrete read and one concrete rule. The read is “show this customer the receipt for `ord-1042`.” The rule is “the purchased lines and their agreed prices must be saved with that receipt.” MongoDB fits that pair because one bounded document holds the complete snapshot. The decision changes if the dominant work is joining order lines to stock, invoices, and adjustments while enforcing rules across those records.

```mermaid
flowchart TD
    A["Checkout design"] --> B{"What must stay consistent?"}
    B -->|One bounded receipt| C["Evaluate a MongoDB receipt document"]
    B -->|Many related records| D["Evaluate PostgreSQL tables and a transaction"]
    C --> E["Verify reads and writes"]
    D --> E
```
1. **Checkout design** starts with the reads and writes the application must support.
2. **What must stay consistent?** asks which facts must change together, even when requests overlap or fail.
3. **One bounded receipt** is a good candidate for a MongoDB document when the order owns its lines and the application usually reads them together. PostgreSQL can also preserve that snapshot.
4. **Many related records** make PostgreSQL tables and a transaction worth evaluating because constraints and transactions can protect relationships across rows. MongoDB multi-document transactions are also an option on a supported deployment.
5. Both designs reach **Verify reads and writes**: run the actual read pattern, exercise conflicting writes, and measure the work on representative data.

If you already run PostgreSQL, keeping the receipt there is a sensible default. PostgreSQL can return related rows or store a snapshot in a `jsonb` column, a binary JSON type, alongside relational keys and constraints. Adding MongoDB also means adding backups, access controls, monitoring, and restore procedures. Use the second database only if the document model solves enough of the workload to justify operating it.

For the MongoDB path, this runnable example inserts the sample receipt through the same Spring configuration as the store. Save it as `ReceiptApplication.java` in the same package. Run it against a fresh local database: rerunning the same insert deliberately produces a duplicate-ID failure. The shipping calls below exercise the state transition, not any external shipping integration.

```java
package com.example.orders;

import java.time.Instant;
import java.util.List;

import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class ReceiptApplication {
    public static void main(String[] args) {
        SpringApplication.run(ReceiptApplication.class, args);
    }

    @Bean
    ApplicationRunner receiptDemo(OrderStore orders) {
        return arguments -> {
            String orderId = "ord-1042";
            orders.place(new OrderReceipt(
                    orderId,
                    "cus-73",
                    Instant.parse("2026-12-01T10:15:00Z"),
                    OrderReceipt.Status.PLACED,
                    List.of(
                            new OrderReceipt.Line("LAMP-12", "Desk lamp", 2, 1299),
                            new OrderReceipt.Line("BULB-03", "Warm bulb", 1, 499)
                    )
            ));

            OrderReceipt receipt = orders.find(orderId).orElseThrow();
            long totalCents = receipt.lines().stream()
                    .mapToLong(line -> line.quantity() * line.unitPriceCents())
                    .sum();
            System.out.println("Receipt total in cents: " + totalCents);
            System.out.println("First transition matched: " + orders.markShipped(orderId));
            System.out.println("Second transition matched: " + orders.markShipped(orderId));
        };
    }
}
```

On a fresh database, these three lines appear among the application logs:

```text
Receipt total in cents: 3097
First transition matched: true
Second transition matched: false
```

Before deploying, test the same update with two concurrent callers, not just two sequential calls. Check the history plan with a customer who has many orders, not just the one receipt in the demo. Finally, try reading an old document after a mapping change. Those checks address three distinct risks: concurrent writes, growing read cost, and stored data that outlives the code that wrote it.

**Key points**
- Choose the data model from the reads and consistency rules you actually have.
- MongoDB works well for bounded documents that represent complete units of work.
- Verify contention, query cost, and schema evolution before putting a new database on the checkout path.
