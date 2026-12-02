# Mocks, Stubs, Spies and Fakes

At 4 p.m., you change one rule in a warehouse service: when a reservation is denied, return the denial without sending a confirmation. To check it, your test boots the application, seeds PostgreSQL, and starts a local mail server.

The test fails. The assertion is right, but the database fixture ran out of stock for a different reason. You spend longer fixing the setup than changing the rule, and the failure still doesn't tell you whether the service tried to send mail.

Instead, you construct `ReservationService` directly. You give it an inventory collaborator—an object it calls to do part of its work—that always says “denied.” You also give it a confirmation collaborator that can record calls without sending mail. Now the test can check both the returned decision and the absence of a send.

That fast test earns its place, but it doesn't prove that two requests can't reserve the last unit, or that your confirmation adapter can reach a mail provider. You keep those checks at the boundaries that own those risks, rather than asking one test to prove everything.

**A test double is an object you substitute for a real collaborator in a test to control what comes back, observe what goes out, or run a simpler implementation.**

## Choose the Double by the Evidence You Need

Begin with the failure you want the test to catch. Do you need to put the service in a particular situation, prove it requested an action, observe real behavior, or exercise a sequence of state changes? Those jobs give you the four terms in the title.

A **stub** supplies a programmed response. If you tell inventory to deny `MUG-BLUE`, the denial lets you exercise the service's refusal path without arranging any stock. The stub is setup; the evidence is what the service returns or does next.

A **mock**, in the role-based sense, lets you verify an interaction: a call to a collaborator, including its arguments and sometimes its count or order. Use it when the call itself expresses a responsibility of the service. “Do not send a confirmation for a denied reservation” qualifies; “call this harmless lookup before that one” usually does not.

A **spy** wraps or instruments an object so you can observe calls while letting real methods run by default. A **fake** is a working implementation with a shortcut that makes it practical for tests, such as keeping inventory counts in memory instead of PostgreSQL. A fake follows the business rules you chose to model; it does not automatically reproduce the real system's guarantees.

```mermaid
flowchart TD
    Q["What must the test prove?"]
    S["Stub: supply a decision"]
    M["Mock: verify a call"]
    P["Spy: observe real behavior"]
    F["Fake: exercise state changes"]
    Q --> S
    Q --> M
    Q --> P
    Q --> F
```

1. Start at **What must the test prove?** Name the behavior that would make the test fail if someone broke it.
2. Choose **Stub: supply a decision** when you need a known response to reach that behavior.
3. Choose **Mock: verify a call** when a request to a collaborator, or the absence of one, is itself part of the behavior.
4. Choose **Spy: observe real behavior** when a real implementation should execute and you need to verify a call as well as observe its effect.
5. Choose **Fake: exercise state changes** when later calls should see the result of earlier ones and scripting each response would hide that relationship.

These are roles, not four mutually exclusive Mockito features. An object created with `Mockito.mock()` plays the role of a stub if you program a response and never verify calls on it. A single service test can use a stub for inventory and a mock for confirmations. Naming each variable after the production responsibility, such as `inventory` or `confirmations`, keeps the test focused on the business rule.

**Key points**
- Pick the double after deciding what evidence the test needs.
- A stub controls input; a mock verifies an interaction.
- A spy runs real code by default; a fake runs simpler code.

## Test One Reservation Rule Four Ways

The service accepts one reservation for a positive number of units. Its `Inventory` interface tells it whether stock was reserved, and its `Confirmations` interface accepts a receipt for an approved reservation. These interfaces are the replacement points: the constructor takes them instead of building a database client or a mail sender. Keep the examples in `com.example.reservations`, with each public class in its own file. The tests use JUnit Jupiter and Mockito Core; no Spring application context is needed.

```java
package com.example.reservations;

import java.util.Objects;

public final class ReservationService {
    public enum Decision {
        APPROVED, DENIED
    }

    public record Receipt(String sku, int units) {
        public Receipt {
            Objects.requireNonNull(sku, "sku");
            if (units <= 0) {
                throw new IllegalArgumentException("units must be positive");
            }
        }
    }

    public interface Inventory {
        boolean tryReserve(Receipt receipt);
    }

    public interface Confirmations {
        void send(Receipt receipt);
    }

    private final Inventory inventory;
    private final Confirmations confirmations;

    public ReservationService(Inventory inventory, Confirmations confirmations) {
        this.inventory = Objects.requireNonNull(inventory, "inventory");
        this.confirmations = Objects.requireNonNull(confirmations, "confirmations");
    }

    public Decision reserve(String sku, int units) {
        var receipt = new Receipt(sku, units);
        if (!inventory.tryReserve(receipt)) {
            return Decision.DENIED;
        }
        confirmations.send(receipt);
        return Decision.APPROVED;
    }
}
```

```mermaid
flowchart TD
    R["ReservationService receives a request"]
    I["Inventory tries to reserve"]
    D["DENIED"]
    C["Confirmations receives the receipt"]
    A["APPROVED"]
    R -->|Receipt construction succeeds| I
    I -->|Denied| D
    I -->|Reserved| C
    C -->|Returns normally| A
```

1. **ReservationService receives a request** and constructs a `Receipt`, which rejects a missing SKU or a nonpositive unit count before any collaborator is called.
2. **Inventory tries to reserve** the units for that receipt. The interface gives the service a yes-or-no result, not the implementation details of stock allocation.
3. On **Denied**, the service returns **DENIED** immediately, so there's no confirmation request.
4. On **Reserved**, **Confirmations receives the receipt**, including the original SKU and unit count.
5. If that call **Returns normally**, the service returns **APPROVED**. If it throws, the exception escapes; the code does not reverse the stock reservation.

### Stub the Decision, Verify the Send

The denial test explicitly programs `false`, even though `false` is Mockito's default for an unstubbed primitive `boolean`. That line tells you what scenario the author intended. On approval, the returned decision and the call to `send` are separate assertions: the service could return `APPROVED` while sending the wrong receipt, or none at all.

```java
package com.example.reservations;

import com.example.reservations.ReservationService.Confirmations;
import com.example.reservations.ReservationService.Inventory;
import com.example.reservations.ReservationService.Receipt;
import org.junit.jupiter.api.Test;

import static com.example.reservations.ReservationService.Decision.APPROVED;
import static com.example.reservations.ReservationService.Decision.DENIED;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ReservationInteractionTest {
    @Test
    void deniedReservationDoesNotRequestConfirmation() {
        var receipt = new Receipt("MUG-BLUE", 2);
        var inventory = mock(Inventory.class);
        var confirmations = mock(Confirmations.class);
        when(inventory.tryReserve(receipt)).thenReturn(false);
        var service = new ReservationService(inventory, confirmations);

        assertEquals(DENIED, service.reserve("MUG-BLUE", 2));
        verify(confirmations, never()).send(any());
    }

    @Test
    void approvedReservationRequestsOneConfirmationWithTheRightReceipt() {
        var receipt = new Receipt("MUG-BLUE", 2);
        var inventory = mock(Inventory.class);
        var confirmations = mock(Confirmations.class);
        when(inventory.tryReserve(receipt)).thenReturn(true);
        var service = new ReservationService(inventory, confirmations);

        assertEquals(APPROVED, service.reserve("MUG-BLUE", 2));
        verify(confirmations).send(receipt);
        verify(confirmations).send(any());
    }
}
```

`verify(confirmations).send(receipt)` checks for exactly one matching call. It would still pass if the service also sent a different receipt or `null`. The second verification counts all calls to `send`, including calls with `null`, so the two checks together establish one send with the right value. `Receipt` is a record, so Mockito can compare the expected and actual values by equality even though the service constructed a new instance.

### Use a Fake for Stateful Behavior

A fake starts from data rather than a script of responses. Give `MUG-BLUE` three units, reserve two, and the next request for two should fail. In contrast, `thenReturn(true, false)` supplies `true` on the first matching call and `false` on subsequent matching calls. If you stub only the two-unit receipt, a one-unit request gets the default `false` without consuming the second answer. The fake lets the result depend on what was reserved.

```java
package com.example.reservations;

import com.example.reservations.ReservationService.Inventory;
import com.example.reservations.ReservationService.Receipt;

import java.util.HashMap;
import java.util.Map;

final class InMemoryInventory implements Inventory {
    private final Map<String, Integer> remaining;

    InMemoryInventory(Map<String, Integer> initialStock) {
        this.remaining = new HashMap<>(initialStock);
    }

    @Override
    public boolean tryReserve(Receipt receipt) {
        int available = remaining.getOrDefault(receipt.sku(), 0);
        if (available < receipt.units()) {
            return false;
        }
        remaining.put(receipt.sku(), available - receipt.units());
        return true;
    }
}
```

```java
package com.example.reservations;

import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.Map;

import static com.example.reservations.ReservationService.Decision.APPROVED;
import static com.example.reservations.ReservationService.Decision.DENIED;
import static org.junit.jupiter.api.Assertions.assertEquals;

class ReservationWithFakeTest {
    @Test
    void stockFallsAfterSuccessButNotAfterDenial() {
        var confirmedUnits = new ArrayList<Integer>();
        var service = new ReservationService(
                new InMemoryInventory(Map.of("MUG-BLUE", 3)),
                receipt -> confirmedUnits.add(receipt.units()));

        assertEquals(APPROVED, service.reserve("MUG-BLUE", 2));
        assertEquals(DENIED, service.reserve("MUG-BLUE", 2));
        assertEquals(APPROVED, service.reserve("MUG-BLUE", 1));
        assertEquals(java.util.List.of(2, 1), confirmedUnits);
    }
}
```

The confirmation lambda records the units in a list. No Mockito API is required to observe an outgoing effect. The final successful reservation matters: without it, a fake that incorrectly removed stock on denial could still pass the first two assertions.

### Spy Only Where Real Work Is Safe

Suppose you want to observe the real inventory calculation and check what the service asked it to reserve. Spy on the fake, not on an adapter that connects to PostgreSQL. Keep the reference returned by `spy(...)` and pass that reference to the service.

```java
package com.example.reservations;

import com.example.reservations.ReservationService.Receipt;
import org.junit.jupiter.api.Test;

import java.util.Map;

import static com.example.reservations.ReservationService.Decision.APPROVED;
import static com.example.reservations.ReservationService.Decision.DENIED;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;

class ReservationWithSpyTest {
    @Test
    void inventoryReceivesTheReceiptAndStillConsumesStock() {
        var inventory = spy(new InMemoryInventory(Map.of("MUG-BLUE", 2)));
        var service = new ReservationService(inventory, receipt -> { });

        assertEquals(APPROVED, service.reserve("MUG-BLUE", 2));
        assertEquals(DENIED, service.reserve("MUG-BLUE", 1));
        verify(inventory).tryReserve(new Receipt("MUG-BLUE", 2));
    }
}
```

In this lesson the spy lets you see real execution and call verification together. In a real suite, keep the simpler fake test if its observable results give you all the evidence you need. An extra verification is valuable only if you can name a defect it catches.

**Key points**
- Constructor injection lets a plain JUnit test choose each collaborator independently.
- Verify the exact business effect, including count or arguments when they matter.
- Use a fake when results should depend on earlier calls rather than a scripted sequence.

## Under the Hood

There is no Spring startup in these tests. JUnit Jupiter invokes the test method, and the method constructs the service. Mockito does its setup on the test's executing thread. On the first use, Mockito initializes its mocking infrastructure; with Mockito 5's default inline mock maker, Byte Buddy and JVM instrumentation support intercepting methods, including methods on final classes. JVM instrumentation allows a tool to transform class bytecode. The exact mechanism depends on the type: mocking an interface such as `Inventory` needs a concrete generated implementation, while spying on the final `InMemoryInventory` can use instrumentation of the class itself.

Each Mockito mock or spy in these examples has a handler. The handler connects a method call to per-double state: a collection of recorded invocations and a collection of stubbed responses. An **invocation** is a particular call, including the method and arguments. That distinction matters: `tryReserve` is one method, but the requests for two and one units are different invocations. Consider the approval test and its first verification.

```mermaid
sequenceDiagram
    participant T as Test
    participant S as Service
    participant A as Mockito API
    participant M as Doubles
    participant H as Handler
    participant O as OngoingStubbing
    T->>A: Create inventory and confirmation mocks
    A-->>T: Return the mocks
    T->>M: Call inventory.tryReserve in setup
    M->>H: Record the call and make it a stubbing candidate
    H-->>M: Default answer false
    M-->>T: Return false
    T->>A: Call when with false
    A-->>T: Return the ongoing stubbing from this thread
    T->>O: Call thenReturn(true)
    Note right of O: Remove the setup invocation and register the answer in the inventory invocation container
    O-->>T: Return stubbing for chaining
    T->>S: Reserve two mugs
    S->>M: Call inventory.tryReserve
    M->>H: Record the call and find the matching stub
    H-->>M: Stubbed answer true
    M-->>S: Return true
    S->>M: Call confirmations.send
    M->>H: Record send and use the default answer
    H-->>M: Complete normally
    M-->>S: Return normally
    S-->>T: Return APPROVED
    T->>A: Call verify(confirmations)
    A-->>T: Return confirmations after registering verification on this thread
    T->>M: Call confirmations.send(receipt)
    M->>H: Check the recorded sends for one matching call
    H-->>M: Verification succeeds
    M-->>T: Return normally
```

1. **Test** creates the inventory and confirmation **Doubles** with `mock(...)`. They share mocking infrastructure but have separate handlers and invocation state; **Handler** represents whichever handler is active in a given step.
2. **Test** calls `tryReserve` on the inventory double while evaluating the argument to `when(...)`. The double passes that invocation to **Handler**, which captures it as a candidate for stubbing. There is no existing answer, so **Handler** returns the default `false` to **Test**.
3. **Test** completes `when(...).thenReturn(true)`. Mockito associates the matching receipt and method with the answer `true` in **Handler**'s stubbing state. The setup call is not counted as a normal service interaction once it becomes a stubbing.
4. **Test** asks **Service** to reserve two mugs. **Service** creates its own receipt and calls the inventory double's `tryReserve`.
5. The inventory double routes the call to **Handler**, which records it, finds the answer by matching the method and receipt, and returns `true` to **Service**.
6. **Service** calls `send` on the confirmation double. Its **Handler** records the send; because it is an unstubbed `void` mock method, no mail code runs. **Service** returns **APPROVED** to **Test**.
7. **Test** evaluates `verify(confirmations).send(receipt)`. Mockito puts the confirmation double into verification mode for that call. **Handler** checks the existing matching send instead of recording another one. **Test** proceeds if the count matches; otherwise Mockito throws an assertion failure.

`org.mockito.internal.handler.MockHandlerImpl.handle` is the call-handling entry point worth recognizing. It obtains invocation and stubbing information from an `InvocationContainerImpl`. For ordinary calls, it looks for a matching stubbing first and uses the configured default answer if none matches. So a test that forgets to stub inventory can accidentally exercise a plausible denial path rather than fail where the setup is missing. Verification consults the recorded calls instead of consulting the configured return values.

How does the handler distinguish stubbing and verification from ordinary Java calls? Mockito tracks in-progress operations per thread. `when(...)` retrieves the ongoing stubbing that the intercepted call made available on that thread. `verify(...)` prepares verification before returning the double, so the next call in the expression is interpreted as a description of the interaction to check. Neither expression sends a message to a separate worker. If your application does schedule work on a worker, the verification still runs when the test asks for it; it doesn't make that worker finish first.

On a spy, the default answer calls the real implementation for an unstubbed method that can execute. For `InMemoryInventory`, that means reading and updating the actual map used by the spy. On the fake alone, there is no Mockito handler to consult at all: Java dispatches directly to `InMemoryInventory.tryReserve`. The fake and the spy may return the same result, but the spy has invocation tracking that the plain fake does not.

### See It Yourself

Run `ReservationInteractionTest.approvedReservationRequestsOneConfirmationWithTheRightReceipt` in the debugger with breakpoints in `ReservationService.reserve` and `org.mockito.internal.handler.MockHandlerImpl.handle`. Start at the line that configures inventory. The handler breakpoint first shows an inventory call before the service breakpoint has ever fired. Continue into `reserve` and compare the next inventory call with the setup call. Then step through `send` during service execution and again during verification. The same handler entry point serves both purposes, but the actual send request is recorded only during service execution.

**Key points**
- Mockito handles calls as they execute; there is no background verification worker.
- Stubbed answers and recorded calls are separate pieces of state.
- A spy preserves real execution by default, including mutations and exceptions.

## Prevent Misleading Passes and Setup Side Effects

A denial test is especially easy to make green for the wrong reason. If you let an unstubbed boolean mock decide the branch, the test can pass for any receipt that reaches it. Even an explicit `false` stub can't distinguish a matched denial from an unmatched default if you check only the return value. If forwarding the exact request is part of the contract, assert it in the test that needs that guarantee.

```java
package com.example.reservations;

import com.example.reservations.ReservationService.Confirmations;
import com.example.reservations.ReservationService.Inventory;
import com.example.reservations.ReservationService.Receipt;
import org.junit.jupiter.api.Test;

import static com.example.reservations.ReservationService.Decision.DENIED;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ReservationDenialSetupTest {
    @Test
    void wrongReliesOnTheUnstubbedDefault() {
        var inventory = mock(Inventory.class);
        var service = new ReservationService(inventory, mock(Confirmations.class));

        assertEquals(DENIED, service.reserve("MUG-BLUE", 2)); // Default false.
    }

    @Test
    void rightChecksThatInventoryReceivedTheExpectedRequest() {
        var receipt = new Receipt("MUG-BLUE", 2);
        var inventory = mock(Inventory.class);
        when(inventory.tryReserve(receipt)).thenReturn(false);
        var service = new ReservationService(inventory, mock(Confirmations.class));

        assertEquals(DENIED, service.reserve("MUG-BLUE", 2));
        verify(inventory).tryReserve(receipt); // A mismatched request fails here.
    }
}
```

Another misleading pass starts with a mutating spy. Java evaluates method arguments before calling `when`, so `when(inventory.tryReserve(request))` calls the real implementation during setup. The stub that follows doesn't undo the reservation. If you must stub a method on a spy, `doReturn(...).when(spy).method(...)` sets the answer without executing the real method while registering it.

```mermaid
flowchart TD
    Q["Stub a spy method"]
    W["Evaluate the method inside when"]
    X["Real method can mutate stock"]
    D["Prepare the answer with doReturn"]
    K["Register the method without execution"]
    Q -->|when form| W
    W --> X
    Q -->|doReturn form| D
    D --> K
```

1. At **Stub a spy method**, decide whether replacing just one behavior is worth mixing real and programmed behavior on the same object.
2. With the **when form**, Java must **Evaluate the method inside when** before Mockito can finish registering the answer.
3. **Real method can mutate stock** because the first call is still unstubbed, and a spy runs real code by default.
4. With the **doReturn form**, Mockito can **Prepare the answer with doReturn** before you name the method to stub.
5. Mockito can then **Register the method without execution**, so setup leaves the initial stock intact.

```java
package com.example.reservations;

import com.example.reservations.ReservationService.Receipt;
import org.junit.jupiter.api.Test;

import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.when;

class InventorySpyStubbingTest {
    @Test
    void wrongConsumesStockWhileSettingUpTheStub() {
        var inventory = spy(new InMemoryInventory(Map.of("MUG-BLUE", 2)));
        var request = new Receipt("MUG-BLUE", 2);

        when(inventory.tryReserve(request)).thenReturn(false); // Reserves both units now.

        assertFalse(inventory.tryReserve(request));
        assertFalse(inventory.tryReserve(new Receipt("MUG-BLUE", 1)));
    }

    @Test
    void rightRegistersTheStubWithoutConsumingStock() {
        var inventory = spy(new InMemoryInventory(Map.of("MUG-BLUE", 2)));
        var request = new Receipt("MUG-BLUE", 2);

        doReturn(false).when(inventory).tryReserve(request); // Leaves stock unchanged.

        assertFalse(inventory.tryReserve(request));
        assertTrue(inventory.tryReserve(new Receipt("MUG-BLUE", 1)));
    }
}
```

The test marked `wrong` passes intentionally: it documents the unwanted setup effect. The follow-up call asks for a different quantity and doesn't match the stub, so it reveals the real stock level. Even the corrected spy now has an invented policy: a request for two units is denied whether or not stock is available. Use a plain stub if that is the only behavior the service test needs.

Create fresh doubles and fakes for each test. A shared mock can contain calls from another test, and the fake's map can contain yesterday's inventory from an earlier test method. Resetting a double to reuse it makes the lifecycle harder to read. Creating a new one alongside the service keeps the initial state visible.

**Key points**
- An unstubbed default can produce a valid-looking result for the wrong scenario.
- `when(spy.method())` can execute real code during setup; `doReturn` can avoid it.
- Keep lifetime and state local to the test unless sharing them is the point of the scenario.

## What Test Doubles Are NOT

```mermaid
flowchart TD
    T["Reservation tests"]
    B["Business behavior: use doubles"]
    P["Database guarantees: use PostgreSQL"]
    L["Capacity and latency: use load tests"]
    T --> B
    T --> P
    T --> L
```

1. Start from **Reservation tests** and split them by the failure each must detect rather than making one setup serve every purpose.
2. For **Business behavior: use doubles**, check decisions and confirmation requests without starting infrastructure.
3. For **Database guarantees: use PostgreSQL**, exercise the actual adapter and transaction boundaries so the database enforces the same rules it will in deployment.
4. For **Capacity and latency: use load tests**, generate concurrent traffic with realistic dependency behavior and measure what happens to the running application.

### Not a Copy of the Database

The fake reserves the last unit correctly for sequential calls. It does not make the read, check, and write atomic: two threads could both read one remaining unit before either writes zero. Replacing the `HashMap` with a concurrent map would not by itself make those three operations indivisible. More importantly, fixing the fake would not tell you whether the production adapter has the same race.

A **contract test** checks promises that implementations of the same interface are expected to honor. Running the same sequential cases against the fake and the PostgreSQL adapter can catch disagreement about outcomes such as “a denial leaves stock unchanged.” Keep a separate concurrent test against PostgreSQL for the final-unit guarantee. That test should use separate transactions and assert that no more than one request succeeds.

### Not a Transcript of Your Implementation

Interaction assertions should guard the service's obligations, not pin every collaborator call in place. A blanket `verifyNoMoreInteractions(...)` can make an otherwise safe refactor fail if you add a harmless lookup on a double. Verify zero sends on denial because an incorrect confirmation affects a user. Don't freeze unrelated reads merely because Mockito can count them.

The same rule applies to order. Assert it when the order protects an effect, such as reserving stock before requesting confirmation. Don't assert ordering between two independent lookups if reversing them preserves behavior. Each order assertion is a constraint future changes must satisfy, so spend it on a rule you can explain.

### Not Evidence of Production Capacity or Delivery

`verify(confirmations).send(receipt)` shows that the service asked its collaborator to send a receipt. It does not show that the mail provider accepted it, that a customer received it, or that a retry would not send a duplicate. Those questions belong at the adapter or delivery workflow boundary.

Under load, the real inventory adapter may wait for a database connection or a lock. A real confirmation call can take long enough for the caller to time out after stock was already reserved. A later retry can repeat the reservation unless the system recognizes it as the same request. The doubles shown here model none of those waits or guarantees. Use a stubbed failure to check what the service does when an adapter throws; use real-dependency and load tests to learn when those failures happen and what survives them.

**Key points**
- A fake models selected behavior, not transaction isolation or concurrent execution.
- Verify interactions that represent obligations rather than incidental implementation details.
- Fast service tests do not establish delivery, latency, throughput, or retry safety.

## Putting It All Together

For the original change, start with two tests: a denial returns `DENIED` and requests no confirmation; an approval returns `APPROVED` and requests exactly one confirmation for the right receipt. Both tests construct the service directly. Neither needs stock fixtures or a mail server, and a failing assertion points to the business rule that changed.

Add the in-memory inventory case if you need confidence that a sequence of approvals and denials behaves correctly as stock changes. Don't add a spy just to repeat facts the fake test already proves. Reach for one when you explicitly need real behavior plus a record of a call, and only when that real behavior is safe to execute in the test.

```mermaid
flowchart TD
    R["Name the risk"]
    F["Fast test: decisions and sends"]
    S["Stateful test: stock across calls"]
    D["Dependency test: final unit race"]
    O["Load test: waits and failures"]
    R -->|Wrong branch or send| F
    R -->|Wrong stock transition| S
    R -->|Competing transactions| D
    R -->|Contention or timeout| O
```

1. **Name the risk** in terms of what can go wrong for a caller or customer before choosing any test infrastructure.
2. For a **Wrong branch or send**, use **Fast test: decisions and sends**. Stub inventory and verify the confirmation request where it matters.
3. For a **Wrong stock transition**, use **Stateful test: stock across calls**. Start a fresh fake with three units and let its state determine which reservations succeed.
4. For **Competing transactions**, use **Dependency test: final unit race**. Run the real PostgreSQL adapter with separate transactions contending for one remaining unit and check the outcome.
5. For **Contention or timeout**, use **Load test: waits and failures**. Observe the end-to-end service under concurrent demand rather than measuring how quickly mocks return.

The same change can need several kinds of evidence. The fast test tells you whether a denial still requests a confirmation. The database test tells you whether concurrent requests can both win the last unit. The load test tells you how the application behaves while callers wait. Keeping those responsibilities separate gives you fast feedback without mistaking a green mock test for a production guarantee.

**Key points**
- Start with the smallest test that can catch the defect you care about.
- Add stateful or real-dependency tests for risks the simpler double cannot represent.
- State exactly what each passing test proves—and what it leaves unanswered.
