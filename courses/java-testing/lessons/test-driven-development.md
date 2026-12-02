# Test-Driven Development

At 9:02 a.m., a warehouse service receives a request to reserve two units of `SKU-42`. It commits the reservation, but the response never reaches the caller. The caller sends the same request again. The service treats it as new and reserves two more units. By the time support finds the duplicate, another customer has been told the item is out of stock.

The team agrees on a rule: within one account, sending the same request ID with the same SKU and quantity must return the original receipt without reserving stock again. Sending that ID with a different SKU or quantity must fail. This is *idempotency*: repeating the same operation does not repeat its effect. Here, the rule also specifies what the caller gets back.

A developer starts by writing a test that sends the request twice. It expects the same receipt and checks how much stock remains. The test fails because the second receipt has a different number. That failure answers a useful question before anyone picks a database strategy: can this test see the bug?

The next change makes that test pass. Then a second test changes the quantity on the replay. It catches a flaw in the first fix: the service returns the old receipt even though the new request asks for something different. The team now has two small examples that distinguish a valid replay from a conflict, and neither example depends on how the service stores receipts.

**Test-driven development (TDD) is a design practice in which you make a test fail for a specific missing behavior, write enough production code to make it pass, and improve the design while the tests stay green.**

## Choose the Next Observable Rule

An *observable rule* is a promise a caller can check through an output, an error, or a change the system exposes. For reservations, the caller gets a receipt and the warehouse can read available stock. Whether the service looks up a request ID before reading stock is not a promise. Treating that lookup order as a requirement would make a harmless implementation change break the test.

The TDD loop is called *red–green–refactor*. Red means the new test fails for the expected reason. Green means the new behavior works and the previous tests still pass. Refactoring means changing the structure without changing the behavior. The order matters: if you change the behavior and rearrange the code at the same time, a failure gives you two places to look.

```mermaid
flowchart LR
    A["One observable rule"] --> B["Red: expected failure"]
    B --> C["Green: passing tests"]
    C --> D["Refactor: same behavior"]
    D --> A
```

1. **One observable rule:** Pick one decision the caller cares about, such as whether an identical replay returns the original receipt.
2. **Red: expected failure:** Write the example and run it against the current code. Read the failure to make sure the example reached the intended decision. A broken fixture does not demonstrate a replay bug.
3. **Green: passing tests:** Add the missing behavior and rerun the relevant tests. The new example should pass without breaking an older promise.
4. **Refactor: same behavior:** Improve a name, remove duplication, or move a responsibility while the examples stay green. Then return to **One observable rule** and pick the next decision.

Pick an example that would make a tempting wrong implementation fail. With five units in stock, reserving two twice leaves one, which exposes a double deduction. Starting with exactly two units would also expose the original bug, but through a later “insufficient stock” exception. That is a good separate example: it checks that a previously successful replay still works after stock has run out.

A useful next red is the same account and request ID with a different quantity. A service that remembers only the receipt can pass the replay test and fail the conflict test. After that, check a changed SKU and an identical request ID from a different account. Each example rules out a different plausible mistake. You do not need a test for every combination if several combinations exercise the same decision.

Before choosing the next test, decide what risk you are addressing. The rules above describe decisions inside one running service. They say nothing about two processes accepting the same request concurrently. A fast test of the decision is worthwhile, but it does not discharge the separate obligation to test atomic writes at the database boundary.

**Key points**
- Start with a promise the caller can observe, not a method you expect the service to call.
- Read the red result; a failure for the wrong reason is not useful evidence.
- Pick the next example by asking which plausible wrong implementation still passes.

## Build the Rule One Test at a Time

Use a plain Java object for the first decision. The *test fixture* is the starting state the test arranges: five units of `SKU-42` and a fresh service. Put the production types under `src/main/java/com/example/reservation/` and the test under `src/test/java/com/example/reservation/`. No Spring application is needed to decide whether a replay should reserve stock again.

The starting implementation below is deliberately wrong. It has a request ID in its input but does not remember it. That gives the first test a meaningful baseline: this code compiles, the first reservation works, and the replay reaches the behavior you want to change.

```java
package com.example.reservation;

import java.util.Objects;

public record ReservationRequest(
        String accountId, String requestId, String sku, int quantity) {

    public ReservationRequest {
        Objects.requireNonNull(accountId);
        Objects.requireNonNull(requestId);
        Objects.requireNonNull(sku);
        if (quantity <= 0) {
            throw new IllegalArgumentException("Quantity must be positive");
        }
    }
}
```

```java
package com.example.reservation;

public record Receipt(long number, String sku, int quantity) {}
```

```java
package com.example.reservation;

import java.util.HashMap;
import java.util.Map;

public final class UntrackedReservations {
    private final Map<String, Integer> stock;
    private long nextReceipt = 1;

    public UntrackedReservations(Map<String, Integer> openingStock) {
        this.stock = new HashMap<>(openingStock);
    }

    public Receipt reserve(ReservationRequest request) {
        int remaining = available(request.sku()) - request.quantity();
        if (remaining < 0) {
            throw new IllegalStateException("Insufficient stock");
        }

        stock.put(request.sku(), remaining);
        return new Receipt(nextReceipt++, request.sku(), request.quantity());
    }

    public int available(String sku) {
        return stock.getOrDefault(sku, 0);
    }
}
```

When following the exercise, first write only `replayReturnsOriginalReceiptWithoutReducingStockAgain`, using `UntrackedReservations` for both occurrences of the service type. Run it before writing the replacement. The first call returns receipt number `1`; the second returns `2`. JUnit stops at the failed receipt assertion, so on this run it does not reach the stock assertion. Keep both assertions: a later implementation could return the right receipt and still deduct stock twice.

Next, make the replay pass by remembering the successful result. Add `changingQuantityOnReplayFailsWithoutReducingStock` and run it before adding the request comparison. If the service checks only the key and returns the receipt, `assertThrows` fails because nothing was thrown. Add the SKU and account tests in the same way: use each one to check a distinct decision. This is the finished test class, not the order in which to write all four tests.

```java
package com.example.reservation;

import java.util.Map;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class ReservationServiceTest {

    @Test
    void replayReturnsOriginalReceiptWithoutReducingStockAgain() {
        ReservationService reservations = new ReservationService(Map.of("SKU-42", 5));

        Receipt original = reservations.reserve(
                new ReservationRequest("account-7", "req-19", "SKU-42", 2));
        Receipt replay = reservations.reserve(
                new ReservationRequest("account-7", "req-19", "SKU-42", 2));

        assertEquals(original, replay);
        assertEquals(3, reservations.available("SKU-42"));
    }

    @Test
    void changingQuantityOnReplayFailsWithoutReducingStock() {
        ReservationService reservations = new ReservationService(Map.of("SKU-42", 5));
        reservations.reserve(new ReservationRequest("account-7", "req-19", "SKU-42", 2));

        assertThrows(RequestConflictException.class, () ->
                reservations.reserve(new ReservationRequest("account-7", "req-19", "SKU-42", 1)));

        assertEquals(3, reservations.available("SKU-42"));
    }

    @Test
    void changingSkuOnReplayFailsWithoutReducingEitherStockCount() {
        ReservationService reservations = new ReservationService(
                Map.of("SKU-42", 5, "SKU-99", 8));
        reservations.reserve(new ReservationRequest("account-7", "req-19", "SKU-42", 2));

        assertThrows(RequestConflictException.class, () ->
                reservations.reserve(new ReservationRequest("account-7", "req-19", "SKU-99", 2)));

        assertEquals(3, reservations.available("SKU-42"));
        assertEquals(8, reservations.available("SKU-99"));
    }

    @Test
    void differentAccountsCanUseTheSameRequestId() {
        ReservationService reservations = new ReservationService(Map.of("SKU-42", 5));

        Receipt first = reservations.reserve(
                new ReservationRequest("account-7", "req-19", "SKU-42", 2));
        Receipt second = reservations.reserve(
                new ReservationRequest("account-8", "req-19", "SKU-42", 2));

        assertNotEquals(first.number(), second.number());
        assertEquals(1, reservations.available("SKU-42"));
    }
}
```

The finished implementation uses a `RequestKey` to define the scope of a request ID and a `CompletedReservation` to pair the accepted input with its receipt. Both are private records: they make the decision easy to read without making the storage layout part of the public interface. `ReservationRequest` is also a record, so two separately constructed requests with equal component values compare equal. The replay test constructs both inputs independently on purpose.

```java
package com.example.reservation;

public final class RequestConflictException extends RuntimeException {
    public RequestConflictException() {
        super("Request ID already used with different reservation details");
    }
}
```

```java
package com.example.reservation;

import java.util.HashMap;
import java.util.Map;

public final class ReservationService {
    private final Map<String, Integer> stock;
    private final Map<RequestKey, CompletedReservation> completed = new HashMap<>();
    private long nextReceipt = 1;

    public ReservationService(Map<String, Integer> openingStock) {
        this.stock = new HashMap<>(openingStock);
    }

    public Receipt reserve(ReservationRequest request) {
        RequestKey key = new RequestKey(request.accountId(), request.requestId());
        CompletedReservation previous = completed.get(key);
        if (previous != null) {
            if (!previous.request().equals(request)) {
                throw new RequestConflictException();
            }
            return previous.receipt(); // A replay never reaches the stock write.
        }

        int remaining = available(request.sku()) - request.quantity();
        if (remaining < 0) {
            throw new IllegalStateException("Insufficient stock");
        }

        Receipt receipt = new Receipt(nextReceipt++, request.sku(), request.quantity());
        stock.put(request.sku(), remaining);
        completed.put(key, new CompletedReservation(request, receipt));
        return receipt;
    }

    public int available(String sku) {
        return stock.getOrDefault(sku, 0);
    }

    private record RequestKey(String accountId, String requestId) {}

    private record CompletedReservation(ReservationRequest request, Receipt receipt) {}
}
```

```mermaid
flowchart TD
    A["Look up account and request ID"] --> B{"Completed reservation?"}
    B -->|No| C{"Enough stock?"}
    C -->|Yes| D["Deduct stock and save receipt"]
    C -->|No| E["Reject for insufficient stock"]
    B -->|Yes| F{"Same request values?"}
    F -->|Yes| G["Return original receipt"]
    F -->|No| H["Reject conflicting replay"]
```

1. **Look up account and request ID:** Build the two-part key and use it to find a **Completed reservation?** A request ID from another account does not match.
2. If **Completed reservation?** is **No**, ask **Enough stock?** Only a new reservation needs available inventory.
3. If **Enough stock?** is **Yes**, **Deduct stock and save receipt**, then return that new receipt. The service now has the input and result it needs for the next replay.
4. If **Enough stock?** is **No**, **Reject for insufficient stock**. Nothing is deducted or saved as completed.
5. If **Completed reservation?** is **Yes**, ask **Same request values?** Matching keys alone cannot establish that the request is a replay.
6. If **Same request values?** is **Yes**, **Return original receipt** without reading or changing stock.
7. If **Same request values?** is **No**, **Reject conflicting replay** and leave both the recorded result and stock alone.

Notice the decision about failures: only successful reservations are remembered. The exception for insufficient stock leaves no completed entry. Do not assume that remembering failures or allowing the same request ID after a restock is a universal requirement. If either matters to clients, agree on the behavior and add an example before building a mechanism for it.

**Key points**
- Use separate request objects to prove equality by value rather than by object identity.
- Check the result and the effect when a bug can affect either independently.
- Keep storage choices private so refactoring them does not rewrite the rule tests.

## Under the Hood

A test method is ordinary compiled Java with metadata that identifies it to a *test engine*, the part of the runner that discovers and executes tests for a particular programming model. In this example, JUnit Jupiter supplies the engine. The JUnit Platform supplies the `Launcher` interface that build tools use to discover tests, request execution, and receive events.

In a Maven project configured to run Jupiter tests, `mvn -Dtest=ReservationServiceTest test` asks the Maven Surefire Plugin to select this class in the test phase. Before the test runs, Maven compiles the necessary production and test sources. If a source file does not compile, there is no Jupiter test invocation yet. That is different evidence from a test invoking `reserve` and getting receipt number `2`.

Discovery turns the runner's class selection into a tree of test descriptors. A descriptor identifies a runnable test or a container that groups tests. Jupiter's `JupiterTestEngine` discovers the class and its `@Test` methods. The Platform exposes that discovered structure as a `TestPlan` so the runner can identify the test whose result it receives. The plan does not contain a reservation service or a stock map. Those are created only when the test body runs.

```mermaid
sequenceDiagram
    participant Runner as Runner
    participant Platform as Platform
    participant Jupiter as Jupiter
    participant Test as Test
    participant Service as Service
    Runner->>Platform: Select test class
    Platform->>Jupiter: Discover tests
    Jupiter-->>Platform: Return test descriptors
    Platform->>Jupiter: Execute discovered tests
    Jupiter->>Test: Invoke replay test
    Test->>Service: Reserve original request
    Service-->>Test: Return new receipt
    Test->>Service: Reserve identical request
    Service-->>Test: Return saved receipt
    Test->>Test: Assert receipt and stock
    Test-->>Jupiter: Return or throw
    Jupiter-->>Platform: Report test result
    Platform-->>Runner: Notify result listener
```

1. **Runner → Platform:** Surefire provides the class selection. This narrows the feedback loop to the class you are changing.
2. **Platform → Jupiter:** The Platform asks `JupiterTestEngine` to discover matching tests. Jupiter recognizes `ReservationServiceTest` and its annotated test methods.
3. **Jupiter → Platform:** The engine returns test descriptors. The Platform now has the tree it needs to identify and report individual tests.
4. **Platform → Jupiter:** The Platform requests execution of the discovered tests. Discovery and execution are different operations: finding a test does not run its body.
5. **Jupiter → Test:** Jupiter creates a test instance and invokes the replay method. With the default per-method lifecycle, a separate instance serves each test method. This method also constructs its own `ReservationService` and opening stock.
6. **Test → Service:** The first `reserve` call looks up the composite key in the `completed` map. It misses, checks the `stock` map, and computes `5 - 2`.
7. **Service → Test:** The service allocates receipt number `1`, stores the new stock count and completed reservation, and returns the new receipt. The test retains it as `original`.
8. **Test → Service:** The second call builds an equal key from a different request object. `HashMap` uses the key's hash to locate candidates and equality to identify the matching key. The service then compares the stored request with the new one.
9. **Service → Test:** The equal request takes the return-before-write path. It gets the saved receipt; stock remains `3`.
10. **Test → Test:** JUnit's `Assertions.assertEquals` checks the receipt values, then checks the stock count. If the first assertion fails, it throws and the second assertion does not run.
11. **Test → Jupiter:** The test method returns normally on success or throws on failure. Jupiter captures the outcome instead of letting one failed assertion terminate the run.
12. **Jupiter → Platform:** The engine reports the execution result for that test descriptor.
13. **Platform → Runner:** The Platform forwards the outcome through the runner's `TestExecutionListener`. The runner can count and report it as a test result.

After discovery, Jupiter invokes each test on an execution thread chosen by the engine. Without parallel execution enabled, Jupiter runs tests sequentially by default. The two calls shown here are synchronous on the thread running the test method. There is no server thread or database transaction, and the method does not send work to an executor. Running test methods in parallel would not change that fact: these methods each construct a separate service, so parallel methods still would not simulate two callers racing on the same reservation.

The short path is why this kind of test is useful during design. A failure points at a small amount of Java and two in-memory maps. It is also why the evidence is narrow. The result does not say that the map contents survive a restart, that transactions roll back together, or that two service instances share the same idea of which request won.

### See It Yourself

From a Maven project with JUnit Jupiter and Surefire configured, run the replay method first against `UntrackedReservations`, then against `ReservationService`. Use your IDE's test debugger for the breakpoint pass.

```bash
mvn -Dtest=ReservationServiceTest#replayReturnsOriginalReceiptWithoutReducingStockAgain test
mvn -Dtest=ReservationServiceTest test
```

Set breakpoints on the `return previous.receipt()` and `stock.put(...)` lines in `ReservationService.reserve`. In the corrected replay test, the first call reaches the stock write; the second reaches the early return instead. Set a breakpoint on the first `assertEquals` to compare `original` and `replay`. When using `UntrackedReservations`, set the equivalent breakpoint on its stock write: both calls reach it and receipt numbers `1` and `2` explain the red result.

**Key points**
- Discovery builds a test tree; execution creates the fixture and runs the methods.
- A failed assertion ends the current method, not the entire test run.
- Two calls on one test thread prove sequential replay behavior, not concurrent safety.

## Put the Race at the Database Boundary

Once the service runs on two replicas, each replica has its own heap, the JVM memory that holds its Java objects. Each can miss the other replica's `completed` entry. Even within one replica, changing the map to a thread-safe collection is not enough: a safe lookup and a safe write do not make the whole lookup–deduct–record sequence indivisible.

Use a database transaction, a unit of work that commits its changes together or rolls them back together. Put the request key and the inventory change in that transaction. A *unique constraint* makes the database reject two stored rows with the same key. An *atomic stock update* checks and deducts stock in one statement, so two distinct requests cannot both spend the same last units.

```mermaid
flowchart TD
    A["Begin transaction"] --> B{"Claim request key?"}
    B -->|Won| C{"Conditional stock update succeeds?"}
    B -->|Lost| D["Read recorded result"]
    D --> E{"Same request values?"}
    E -->|Yes| F["Return saved receipt"]
    E -->|No| G["Return conflict"]
    C -->|Yes| H["Save receipt and commit"]
    C -->|No| I["Roll back claim"]
```

1. **Begin transaction:** Start the database unit of work under PostgreSQL's `READ COMMITTED` isolation level. At this level, a new statement can see changes committed before it begins.
2. **Claim request key?** Try to insert the account and request ID under a unique constraint. **Won** means this transaction inserted the key. **Lost** means another transaction committed that key.
3. On **Won**, ask **Conditional stock update succeeds?** Deduct the quantity only if the row has enough units at the time of the update.
4. If the update succeeds, **Save receipt and commit**. The inventory change and recorded receipt become visible together. Return the new receipt only after the commit succeeds.
5. If the update does not succeed, **Roll back claim**. The transaction leaves no completed reservation or stock deduction for that attempt.
6. On **Lost**, **Read recorded result** in a new statement in the same transaction. That gives the statement a fresh view of committed data after the competing insert.
7. With the recorded result, ask **Same request values?** Compare the SKU and quantity, not just the key.
8. If the values match, finish the transaction and **Return saved receipt** without another inventory update.
9. If the values differ, finish the transaction without changing inventory and **Return conflict**.

Here is the wrong stock update, written as a PostgreSQL prepared statement. The caller reads stock, subtracts in Java, and supplies the absolute quantity to write. With five units left, two callers can both read five, both compute three, and both report a successful reservation. The final count of three hides the fact that the service handed out four units.

```sql
PREPARE overwrite_stock(text, integer) AS
UPDATE inventory
SET available = $2 -- Wrong: this value came from an earlier read.
WHERE sku = $1;
```

The right update supplies the requested quantity, not the caller's estimate of remaining stock. In this example, `inventory` already exists with `sku` as its primary key and a nonnegative integer `available` column. A *prepared statement* is a named SQL statement with typed placeholders here; the Java adapter would bind the equivalent inputs through its database client.

```sql
CREATE TABLE reservation_request (
    account_id text NOT NULL,
    request_id text NOT NULL,
    sku text NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    receipt_number bigint,
    PRIMARY KEY (account_id, request_id)
);

PREPARE claim_request(text, text, text, integer) AS
INSERT INTO reservation_request (account_id, request_id, sku, quantity)
VALUES ($1, $2, $3, $4)
ON CONFLICT (account_id, request_id) DO NOTHING
RETURNING request_id;

PREPARE deduct_stock(text, integer) AS
UPDATE inventory
SET available = available - $2
WHERE sku = $1 AND available >= $2 -- Check the current row in the write.
RETURNING available;
```

These statements show the decisions, not a complete persistence adapter. `claim_request` returning a row means you own the claim in the current transaction. Run `deduct_stock`, save the assigned receipt number on the claimed row, then commit. The nullable receipt column represents an unfinished claim inside that transaction; the adapter must never commit such a row. If `deduct_stock` returns no row, roll back. If `claim_request` returns no row, read the recorded request and receipt with a separate statement. Do not turn the claim into a committed placeholder followed by a second transaction unless you also design how callers recover abandoned placeholders.

Drive the adapter with a test against PostgreSQL. For a controlled contention example, use two database connections. Let the first transaction hold an inserted claim open, start the attempt for the same key on the second connection, then allow the first transaction to finish. Where it matters to establish overlap, observe the second session waiting on a database lock before releasing the first. Check that both callers get the same receipt and commit only one deduction. Give the test bounded waits and ensure cleanup releases the waiting connection even if an assertion fails. Two tasks submitted to an executor without any coordination may simply run one after the other and miss the race.

Add a separate example for two different request IDs contending for the last units. A unique request key cannot protect inventory across distinct keys. With three units left and two requests for two, the rule is that one succeeds, one cannot reserve, and one unit remains. Also exercise the rollback path: a failed attempt to reserve must not leave a committed claim that turns a later call into a replay of a nonexistent receipt.

Contention is also a production cost. Many simultaneous replays for one key can queue behind its first transaction while each waiting caller occupies a database connection. Different request keys can still queue on a popular SKU's inventory row. Keep remote calls out of the transaction, bound how long requests can wait, and decide explicitly which errors clients may retry. A caller can lose its response after a successful commit, so a retry must reuse the same request ID. Retain records at least as long as the retry window you promise; once a record is gone, the server cannot recognize that ID as a replay.

**Key points**
- Verify a race where it occurs: different transactions using the same database.
- Guard request identity with a unique key and guard inventory with a conditional write.
- Hold the claim, stock update, and receipt in one transaction, and bound contention waits.

## What Test-Driven Development Is NOT

```mermaid
flowchart LR
    A["Test design decision"] --> B["Behavior rather than call order"]
    A --> C["Smallest boundary that proves the rule"]
    A --> D["Specific evidence rather than certainty"]
```

1. **Test design decision:** Start by asking what change in behavior should make this test fail.
2. **Behavior rather than call order:** Assert what the caller sees unless the interaction itself is part of a promise.
3. **Smallest boundary that proves the rule:** Use plain Java for the replay decision and a real database for transaction behavior. Choose the scope by the failure you need to expose.
4. **Specific evidence rather than certainty:** A green result supports the example you exercised. It does not settle untested questions about failure, concurrency, or load.

### Not a Transcript of the Implementation

An interaction test checks that one object called another with certain arguments or in a certain order. If you mock a receipt store and require exactly one lookup per request, you can get a red result merely by introducing a cache. The receipt and stock might still be correct. Worse, a lookup expectation on its own would not catch a service that returns a saved receipt and then deducts inventory again.

Use interaction checks when the call is itself an observable obligation. For example, if reserving stock triggers a charge at an external payment provider, sending that charge twice is a defect even if your local receipt looks fine. A check at that boundary is justified; checking the order of private map operations is not.

### Not a Rule That Every Test Must Start a Server

A broader test incurs more setup and gives you more places to search when it fails. If changing the request comparison requires a database and an HTTP server on every run, feedback slows without adding evidence about the comparison. The in-memory tests offer a direct failure for that rule. Conversely, they cannot tell you whether a PostgreSQL lock or transaction behaves as expected. Use the database test for that question and add an HTTP test only for promises that belong to HTTP, such as how the service reports a conflicting replay to a client.

### Not a Guarantee That You Found Every Failure

TDD does not generate the requirements you forgot to ask about. A green replay test says nothing about an expired request record. A green two-connection test says nothing about how a busy connection pool behaves when callers retry together. You still need to decide the retry window, the retention policy, and what operational signals would show the service falling behind. You do not need to force those questions into the first test; you need to know which ones that test leaves open.

**Key points**
- Test interactions when they are promises, not because they are easy to count.
- Choose test scope by the risk, not by a rule that everything must be isolated or integrated.
- A passing test is evidence for a case, not a claim about every operating condition.

## Putting It All Together

Start the next reservation change with a rule you can state without naming a class. For example: “A replay still returns its original receipt when the first reservation used the last two units.” This is a sharper question than “Does idempotency work?” because it places the duplicate check in tension with the normal stock check.

In the implementation shown, this example should already pass. Do not manufacture a failing test or claim that it drove code that already existed. Add it if it protects a real risk: it would catch a future refactor that moves the stock check ahead of the replay decision. When the next genuinely missing rule arrives, use its first expected failure to drive the change.

```mermaid
flowchart LR
    A["Caller promise"] --> B["Fast rule test"]
    B -->|Expected failure| C["Small implementation change"]
    B -->|Already passes| F{"Does the promise depend on shared database state?"}
    C --> F
    F -->|Yes| D["Database boundary test"]
    F -->|No| E["Production signals"]
    D --> E
    E --> A
```

1. **Caller promise:** State the response and effect in concrete terms, including what makes two requests the same.
2. **Fast rule test:** Turn one promise into a focused example. If the behavior is missing, verify that the current code fails on the expected assertion.
3. **Small implementation change:** Make the example pass, then improve structure separately. Keep the observable behavior stable during the cleanup.
4. **Database boundary test:** When the promise crosses threads, processes, or commits, test the actual shared boundary. Check committed receipts and counts, not just whether the calls returned.
5. **Production signals:** Watch replay counts, conflicts, and transaction wait times. If you discover a new failure, turn it into a revised **Caller promise** and choose the smallest test that can reproduce it.

During review, ask two questions: “What plausible mistake would make this test fail?” and “What important mistake could still get through?” For the replay test, a second stock deduction should fail it even if the receipt matches. For the in-memory suite as a whole, per-process state can still pass every test. The database tests close that gap without making every change to the request comparison depend on a database run.

**Key points**
- Make expected failures part of the work, not a story reconstructed after the code is written.
- Keep tests at the level where each promise can actually fail.
- Turn production failures into focused examples that would have caught them.
