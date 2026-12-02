# Chain of Responsibility

A subscription service receives a refund request for $28. Its controller checks the refund window, sees that the amount is below the automatic approval limit, and approves it. Six months later, the same method also handles disputes and decides which requests need a person. Adding a rule now means reading every branch to find out which decisions it might override.

The problem becomes obvious when a disputed $28 request gets approved. The amount check ran first and returned before the dispute check could see the request. Both checks were correct in isolation. Their order was wrong, and the code made that order difficult to review.

The team gives each check its own handler: an object that examines a request and says either “I have a decision” or “pass this on.” A short, explicit list puts the dispute check ahead of automatic approval. The controller no longer knows which check will decide.

After the change, the disputed $28 request goes to review. An undisputed $28 request inside the refund window still gets approved. The team can test both outcomes and point to the exact place where the order is set.

**Chain of Responsibility is a behavioural pattern that sends a request through an ordered sequence of handlers until one takes responsibility for the outcome or the sequence runs out.**

## The Decision and the Order

A refund request in this lesson contains three facts: the amount in cents, the number of days since purchase, and whether the payment is disputed. Assume those facts come from trusted service data, not directly from a customer. A *decision* is one of three outcomes: approve the refund, decline it, or send it to manual review. Approving here means returning a policy decision, not moving money.

A handler that *passes* makes no decision. The next handler gets the same request. A handler that *decides* ends the search, even when its decision is to decline or ask for review. This distinction matters: a decline is an answer, not an invitation to ask the next handler for a different one.

Our example policy gives disputes first priority, even when the purchase is outside the normal refund window. If there is no dispute, a purchase older than 30 days is ineligible. A request that survives those checks is approved automatically if it is for 5,000 cents or less. Anything left goes to manual review. The order between disputes and the refund window is a business choice, not a requirement of the pattern.

```mermaid
flowchart TD
    A["Refund request"] --> B["Dispute check"]
    B -->|"Disputed"| C["Manual review"]
    B -->|"Pass"| D["Refund window"]
    D -->|"Older than 30 days"| E["Decline"]
    D -->|"Pass"| F["Small refund"]
    F -->|"At most 5000 cents"| G["Approve"]
    F -->|"Pass"| H["Manual review fallback"]
```

1. **Refund request** enters **Dispute check** first so a disputed amount cannot reach automatic approval.
2. If the payment is **Disputed**, **Dispute check** sends it to **Manual review** and processing stops, regardless of age or amount.
3. If **Dispute check** returns **Pass**, **Refund window** checks the purchase age because the dispute rule made no decision.
4. If the purchase is **Older than 30 days**, **Refund window** returns **Decline** and processing stops.
5. Otherwise **Refund window** returns **Pass**, so **Small refund** checks the amount. A purchase exactly 30 days old reaches this step.
6. If the amount is **At most 5000 cents**, **Small refund** returns **Approve** and processing stops. Otherwise it returns **Pass**, so **Manual review fallback** supplies a decision rather than leaving the caller with no answer.

A chain makes sense when the rules change for different reasons and you need to make their priority visible. The dispute rule might change because the payments team revises its review policy. The amount rule might change because support adjusts its approval limit. Separate handlers let you change either rule without rewriting the other.

An ordered `if` statement can implement the same policy. If three conditions are stable and fit comfortably in one method, keep them there. A chain earns its extra types when independent tests, replaceable rules, or a clear place to assemble the order save more effort than the indirection costs.

**Key points**
- Passing means “no decision”; deciding means “stop,” even for a decline.
- Rule order is part of the business policy, not just an implementation detail.
- Use a plain conditional when splitting the rules would make the policy harder to read.

## Build an Explicit Chain

This implementation keeps the order in one place. Handlers do not hold references to one another; a dispatcher, `RefundChain`, calls them in turn. This is a list-based implementation of the pattern. Putting the “who is next?” decision in the dispatcher lets a handler focus on its own rule and makes the whole order readable in one method.

Each Java block belongs in a file named after its public top-level type. The first two files define the request and its possible decisions. The request constructor rejects invalid data before any policy runs. An invalid amount is not the same thing as a valid amount that the service declines to refund.

```java
package com.example.refund;

public record RefundRequest(long amountCents, int daysSincePurchase, boolean disputed) {
    public RefundRequest {
        if (amountCents <= 0) {
            throw new IllegalArgumentException("Refund amount must be positive");
        }
        if (daysSincePurchase < 0) {
            throw new IllegalArgumentException("Purchase age must not be negative");
        }
    }
}
```

```java
package com.example.refund;

public enum RefundDecision {
    APPROVE,
    DECLINE,
    MANUAL_REVIEW
}
```

`RefundHandler` returns an `Optional<RefundDecision>`, a container that is either empty or holds one decision. Empty means pass. A present `MANUAL_REVIEW` still stops the chain: the handler has answered the question of what to do with the request.

```java
package com.example.refund;

import java.util.Optional;

@FunctionalInterface
public interface RefundHandler {
    Optional<RefundDecision> evaluate(RefundRequest request);
}
```

The dispatcher takes its handlers through its constructor and calls `List.copyOf` to retain an unmodifiable snapshot of their order. The list cannot be reordered after construction, but that guarantee does not make the handlers themselves immutable. Our handlers will be stateless: they do not keep information from one request to the next.

```java
package com.example.refund;

import java.util.List;
import java.util.Objects;

public final class RefundChain {
    private final List<RefundHandler> handlers;

    public RefundChain(List<RefundHandler> handlers) {
        this.handlers = List.copyOf(handlers);
    }

    public RefundDecision decide(RefundRequest request) {
        Objects.requireNonNull(request, "request");
        for (RefundHandler handler : handlers) {
            var result = handler.evaluate(request);
            if (result.isPresent()) {
                return result.orElseThrow(); // A decision stops the chain here.
            }
        }
        return RefundDecision.MANUAL_REVIEW; // No handler decided.
    }
}
```

Manual review is the fallback rather than approval. In this domain, not matching an automatic approval rule is not evidence that the refund is safe to issue. The fallback belongs to the dispatcher in this example so that even an empty chain cannot accidentally approve a refund. An empty or incomplete list can still be a configuration mistake; the fallback does not replace tests of the assembled policy.

```mermaid
flowchart LR
    A["RefundPolicy.standard"] -->|"Supplies ordered handlers"| B["RefundChain"]
    B -->|"Takes a snapshot"| C["Handler list"]
    D["Caller"] -->|"Calls decide"| B
    B -->|"Calls evaluate in order"| E["RefundHandler"]
    E -->|"Returns empty or a decision"| B
    B -->|"Returns the handler's decision or fallback MANUAL_REVIEW"| D
```

1. **RefundPolicy.standard** supplies **RefundChain** with the rules in the order required by the refund policy.
2. **RefundChain** takes a snapshot as its **Handler list**, preserving that order even if the supplied list later changes.
3. The **Caller** calls `decide` on **RefundChain** with a single request; it does not select a handler.
4. **RefundChain** calls `evaluate` on each **RefundHandler** from the **Handler list** in order until one decides.
5. The current **RefundHandler** returns empty or a decision to **RefundChain**. Empty advances the loop; a decision ends it.
6. **RefundChain** returns the handler's decision to the **Caller**, or review if the list ran out.

Here is the assembly point. Each method reference, such as `RefundPolicy::checkDispute`, supplies the implementation of `RefundHandler.evaluate` by pointing to a matching static method. Keeping the small rules together preserves readability. A rule that grows substantial dependencies can become a separate class implementing `RefundHandler` without changing the dispatcher.

```java
package com.example.refund;

import java.util.List;
import java.util.Optional;

public final class RefundPolicy {
    private static final int REFUND_WINDOW_DAYS = 30;
    private static final long AUTO_APPROVAL_LIMIT_CENTS = 5_000;

    private RefundPolicy() {
    }

    public static RefundChain standard() {
        return new RefundChain(List.of(
                RefundPolicy::checkDispute,
                RefundPolicy::checkRefundWindow,
                RefundPolicy::checkSmallRefund));
    }

    private static Optional<RefundDecision> checkDispute(RefundRequest request) {
        return request.disputed()
                ? Optional.of(RefundDecision.MANUAL_REVIEW)
                : Optional.empty();
    }

    private static Optional<RefundDecision> checkRefundWindow(RefundRequest request) {
        return request.daysSincePurchase() > REFUND_WINDOW_DAYS
                ? Optional.of(RefundDecision.DECLINE)
                : Optional.empty();
    }

    private static Optional<RefundDecision> checkSmallRefund(RefundRequest request) {
        return request.amountCents() <= AUTO_APPROVAL_LIMIT_CENTS
                ? Optional.of(RefundDecision.APPROVE)
                : Optional.empty();
    }
}
```

`RefundPolicy.standard()` is the place to review precedence. The amount handler deliberately does not repeat the age and dispute checks. Repeating them would give you two places to update each policy and could let the copies disagree. The trade-off is that the amount handler is correct only in a chain where the earlier checks have had their turn. Test that assembly as well as any handler you test on its own.

**Key points**
- Use an ordered list to make priority visible at assembly time.
- Model a pass separately from every business decision.
- Give unmatched requests an explicit fallback; never let “no match” turn into approval by accident.

## Under the Hood

There are two distinct execution paths: building the chain and deciding a request. In a Spring application, you can call `RefundPolicy.standard()` once from a bean factory method, a method whose result becomes an object managed by Spring. Without Spring, you can call it once during application startup and reuse the returned object. Nothing about the dispatcher requires a container.

At construction time, `List.of` collects the three method references in source order. Java makes each reference usable as a `RefundHandler` because the target interface has one abstract method and the referenced static method matches it. Creating the references does not run the rules. `RefundChain` stores the result of `List.copyOf` in its final field. The important guarantee is the unmodifiable sequence, not whether the JDK allocates a second list for this particular input.

At request time, take an undisputed request of 2,800 cents made 10 days after purchase. The caller passes the request object to `RefundChain.decide`. For a `List`, Java's enhanced `for` loop uses the `Iterator` interface: it obtains an iterator, uses `hasNext()` to check for another element, and calls `next()` to obtain the next handler. The iterator is local to this invocation; the chain does not store a shared position.

```mermaid
sequenceDiagram
    participant C as Caller
    participant R as RefundChain
    participant D as Dispute
    participant W as Window
    participant S as Small refund
    C->>R: decide request
    R->>D: evaluate request
    D-->>R: empty
    R->>W: evaluate request
    W-->>R: empty
    R->>S: evaluate request
    S-->>R: Optional.of(RefundDecision.APPROVE)
    R-->>C: APPROVE
```

1. **Caller** invokes `decide` on **RefundChain** with the undisputed 2,800-cent request. **RefundChain** checks that the reference is non-null and starts iterating over its handler list.
2. **RefundChain** calls `evaluate` on **Dispute**, which runs `RefundPolicy.checkDispute`. **Dispute** returns empty because the payment is not disputed, so the chain advances.
3. **RefundChain** calls `evaluate` on **Window**, which runs `RefundPolicy.checkRefundWindow`. **Window** returns empty because 10 days falls inside the refund window, so the chain advances again.
4. **RefundChain** calls `evaluate` on **Small refund**, which runs `RefundPolicy.checkSmallRefund`. **Small refund** returns a present decision, `APPROVE`, because 2,800 cents is within the limit.
5. **RefundChain** reads that decision from the `Optional` and returns `APPROVE` to **Caller**. It neither advances the iterator again nor uses the fallback.

Inside the loop, `handler.evaluate(request)` is a call through the `RefundHandler` interface. The receiver selected from the list determines which implementation is invoked. The condition inside that implementation decides whether it returns empty or a result. Those are different decisions: Java selects which method to invoke, while your policy decides whether the search should end.

The same thread runs the dispatcher and each handler. There is no task submission, queue, or thread switch in this code. If the caller is a servlet request thread, that thread stays in `decide` until a handler decides, the list is exhausted, or an exception escapes. The code behaves the same if the caller runs on a virtual thread: the chain itself still performs the calls one at a time.

Each call has its own iterator and current result. The handler list, by contrast, is shared by calls using the same `RefundChain` instance. The example can share that list because its handlers read only immutable request data and constants. A handler that stores “the current refund request” in a field would break that assumption: two calls could overwrite each other's data even though the list itself never changes.

If every handler passes, `hasNext()` eventually returns `false`, and the dispatcher returns `MANUAL_REVIEW`. If `evaluate` throws, the exception leaves `decide`; the loop does not try the next handler. That is intentional. “The rule could not determine whether this payment was disputed” is not equivalent to “the payment was not disputed.”

The number of handler evaluations is bounded by the length of the list. The elapsed time is not bounded by that length alone. With these in-memory checks, the work is small. If one handler waits on a database or remote service, every request that reaches it waits for that operation before any later handler runs.

### See It Yourself

Set a breakpoint on `handler.evaluate(request)` and another on the fallback `return RefundDecision.MANUAL_REVIEW`. Run the assembled-policy tests in the final section. For `approvesAnEligibleSmallRefund`, step into the three rule methods in list order and inspect `result` after each call. For `reviewsADisputeEvenOutsideTheRefundWindow`, the first result is present and the other methods are not called. For `reviewsARefundOverTheAutomaticLimit`, all three results are empty and execution reaches the fallback breakpoint.

**Key points**
- Chain construction establishes the handler order; each call gets its own iteration state.
- Calls run in order on the caller's thread and stop at the first decision.
- A handler exception is a failure, not a pass.

## Failure Modes Under Load

The easiest production bug to introduce is a change that looks like a harmless reorder. Suppose someone moves automatic approval to the front to make small refunds finish sooner. The implementation below compiles and works for an ordinary eligible $28 refund. It also approves both a disputed $28 refund and an undisputed $28 refund made 45 days after purchase, because neither restriction gets a turn.

```java
package com.example.refund;

import java.util.List;
import java.util.Optional;

public final class MisorderedRefundPolicy {
    private MisorderedRefundPolicy() {
    }

    public static RefundChain create() {
        RefundHandler smallRefund = request -> request.amountCents() <= 5_000
                ? Optional.of(RefundDecision.APPROVE)
                : Optional.empty();
        RefundHandler dispute = request -> request.disputed()
                ? Optional.of(RefundDecision.MANUAL_REVIEW)
                : Optional.empty();
        RefundHandler refundWindow = request -> request.daysSincePurchase() > 30
                ? Optional.of(RefundDecision.DECLINE)
                : Optional.empty();

        return new RefundChain(List.of(smallRefund, dispute, refundWindow)); // Wrong: approval wins.
    }
}
```

The fix is not to make each handler check everything. Keep the precedence in `RefundPolicy.standard()`: dispute, window, then amount. Then test requests that match more than one rule. A test where only one handler could decide will still pass after many wrong reorders. A disputed $28 request 45 days after purchase checks the priority of dispute over both other rules; an undisputed $28 request of the same age separately checks the priority of the window over the amount.

The harder failure arrives when one of the facts stops being local. Suppose dispute status must now come from a payment service. A *timeout* sets a limit on how long the caller waits for an operation. If the payment lookup times out and the dispute handler returns `Optional.empty()`, the fail path is indistinguishable from a legitimate pass. During an outage, eligible small refunds could get approved precisely when the service has the least information about them.

```mermaid
flowchart TD
    A["Payment lookup"] -->|"Known status"| B["Trusted dispute fact"]
    A -->|"Timeout"| C["Missing dispute fact"]
    B -->|"Evaluate policy"| D["RefundChain"]
    C -->|"Wrong: evaluate with disputed = false"| D
    D -->|"Undisputed flag, age at most 30 days, amount at most 5,000 cents"| E["APPROVE"]
    C -->|"Right: preserve uncertainty"| F["Review or temporary failure"]
```

1. **Payment lookup** attempts to obtain dispute status before the refund service decides.
2. A **Known status** supplies a **Trusted dispute fact**. The caller can use that fact to **Evaluate policy** with **RefundChain**, which can distinguish disputed from undisputed requests.
3. A **Timeout** leaves a **Missing dispute fact**. No policy result follows from the missing data itself.
4. The **Wrong: evaluate with disputed = false** branch supplies an invented fact to **RefundChain**. If the window check passes and the amount handler decides `APPROVE`, the chain returns that decision. If all handlers pass, it returns `MANUAL_REVIEW`.
5. The **Right: preserve uncertainty** branch yields **Review or temporary failure**. Use review if someone can resolve the missing fact there; otherwise return a temporary failure so the caller can try again later.

Our `RefundRequest` can hold a known `true` or a known `false`, but it cannot represent unknown dispute status. If the lookup fails, do not build a `RefundRequest` by defaulting the flag to `false`. Handle the failure where you acquire the facts. That keeps the in-memory policy independent of the payment service and makes the two outcomes visible: the policy chose manual review, or the service could not gather enough information to evaluate the policy.

Under load, a slow dependency hurts even if it eventually answers correctly. Each call that reaches it occupies time and may hold a connection or an in-flight request slot. Virtual threads do not create more downstream connections or make the payment service accept more simultaneous work. Give the lookup a timeout within the time available for the whole request. Retrying every failure can add traffic to a service that is already overloaded, so do not add retries simply because a handler is easy to wrap.

Keep policy evaluation free of changes to external state. An approval handler should not issue a refund, just as a review handler should not create a review ticket. Once the chain returns, a separate operation can act on the decision. When that operation must be safe to repeat, use a stable identifier for the refund attempt and enforce duplicate protection at the action boundary. A first-match chain prevents later rules from running within one call; it does not prevent two calls for the same request.

For diagnosis, record the deciding rule and outcome, along with failures and timing for external lookups. The example returns only the outcome. If you need reliable rule attribution, give handlers explicit identifiers and return or record the identifier where the dispatcher observes the decision. Two different paths can produce `MANUAL_REVIEW`, and a total that combines them cannot tell you whether disputes rose or more requests exceeded the automatic limit.

**Key points**
- Test overlapping rules to catch precedence bugs.
- Do not turn a failed lookup of a fact required for approval into a pass or a permissive default.
- Measure slow dependencies and enforce time limits where those calls happen.
- Decide first; perform and deduplicate external actions separately.

## What Chain of Responsibility Is NOT

The useful question is not whether a request goes through several objects. It is who chooses which object runs, whether work continues after a decision, and what counts as a completed request. Those answers distinguish this pattern from three designs you might otherwise reach for.

```mermaid
flowchart TD
    A["How should the request run?"] -->|"First decision wins"| B["Chain of Responsibility"]
    A -->|"Every stage contributes"| C["Pipeline"]
    A -->|"Use one selected algorithm"| D["Strategy"]
    A -->|"Layers wrap a required operation"| E["Decorator"]
```

1. **How should the request run?** asks what runtime contract the caller needs, not how many classes the implementation contains.
2. **First decision wins** leads to **Chain of Responsibility**. In the refund example, a dispute decision means neither eligibility check nor automatic approval runs.
3. **Every stage contributes** leads to a **Pipeline**. On the normal path, each configured stage performs a required part of the work.
4. **Use one selected algorithm** leads to **Strategy**. The caller can invoke a supplied implementation without knowing which algorithm was selected or trying candidates in order.
5. **Layers wrap a required operation** leads to **Decorator**. The layers add behaviour around an operation the caller still intends to run.

### Not a Pipeline

A pipeline performs successive stages of work. For a service that parses a request, validates it, and stores it, the normal path requires all three stages. A failure can abort the pipeline, but a successful parse is not a completed request. In the refund chain, a successful dispute check that returns `MANUAL_REVIEW` *is* a completed policy decision.

This is also why universal requirements belong outside the chain. If every refund request must pass an authorization check, run that check before calling the policy. Putting it after automatic approval would allow some requests to skip it by design.

### Not Strategy

A strategy is a selected implementation of an algorithm. If you already know which regional refund policy applies to a purchase, select that policy and evaluate it. There is no need to let one region decline to handle the request before asking the next region.

The two ideas can coexist without becoming the same thing. The selected regional policy might use a chain internally because it has several rules with competing priorities. Selection answers “which policy applies?” The chain answers “which rule decides?”

### Not Decorator

A decorator wraps an object and adds behaviour around its operation. For example, a timing wrapper around `RefundChain.decide` reads the clock, calls the chain, then records elapsed time. It normally delegates because the chain is still responsible for returning the decision.

A dispute handler does not wrap the window handler to add behaviour before or after it. It either supplies the answer or passes control back to the dispatcher. Use a wrapper when every call should be measured; use a handler when only some calls should terminate at that rule.

**Key points**
- Pipeline stages perform successive work; these handlers compete to provide a decision.
- Strategy selects an algorithm before invoking it; a chain finds the deciding handler during the call.
- Decorators wrap an operation; handlers can end the search without invoking any later rule.

## Putting It All Together

Build the policy where the application is wired together. Before invoking it, gather the trusted facts needed to construct `RefundRequest`. After it returns, let the service act on the decision. Keeping those steps distinct makes it possible to test priority without a web server, a database, or a payment service.

```mermaid
flowchart LR
    A["Refund service"] -->|"Gathers facts"| B["RefundRequest"]
    B -->|"Supplied to decide"| C["RefundChain"]
    C -->|"Returns policy result"| D["RefundDecision"]
    D -->|"Guides next action"| E["Refund service action"]
```

1. **Refund service** gathers the trusted amount, purchase age, and dispute status. It constructs **RefundRequest** only when it has the facts needed for the policy.
2. The service supplies **RefundRequest** to `decide` on **RefundChain**, which walks the rules in the assembled order.
3. **RefundChain** returns **RefundDecision** from the first deciding rule or from the fallback. It does not issue a refund or open a ticket.
4. **RefundDecision** guides **Refund service action**: issue an approved refund through the payment operation, return a decline, or arrange manual review.

Test the assembled chain as well as the dispatcher. The first group below pins down the business policy: it covers overlapping rules, the exact limits, and an unmatched request. The last test pins down the dispatch contract by putting a handler that must never run after one that decides.

```java
package com.example.refund;

import java.util.List;
import java.util.Optional;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

final class RefundPolicyTest {
    private final RefundChain policy = RefundPolicy.standard();

    @Test
    void approvesAnEligibleSmallRefund() {
        assertEquals(RefundDecision.APPROVE,
                policy.decide(new RefundRequest(2_800, 10, false)));
    }

    @Test
    void reviewsADisputeEvenOutsideTheRefundWindow() {
        assertEquals(RefundDecision.MANUAL_REVIEW,
                policy.decide(new RefundRequest(2_800, 45, true)));
    }

    @Test
    void declinesAnExpiredRefundEvenWhenTheAmountIsSmall() {
        assertEquals(RefundDecision.DECLINE,
                policy.decide(new RefundRequest(2_800, 31, false)));
    }

    @Test
    void approvesAtBothInclusiveLimits() {
        assertEquals(RefundDecision.APPROVE,
                policy.decide(new RefundRequest(5_000, 30, false)));
    }

    @Test
    void reviewsARefundOverTheAutomaticLimit() {
        assertEquals(RefundDecision.MANUAL_REVIEW,
                policy.decide(new RefundRequest(5_001, 10, false)));
    }

    @Test
    void skipsEveryHandlerAfterTheFirstDecision() {
        RefundHandler decline = request -> Optional.of(RefundDecision.DECLINE);
        RefundHandler mustNotRun = request -> {
            throw new AssertionError("A decision must stop the chain");
        };
        var chain = new RefundChain(List.of(decline, mustNotRun));

        assertEquals(RefundDecision.DECLINE,
                chain.decide(new RefundRequest(2_800, 10, false)));
    }
}
```

When you add a rule, first write down which existing decisions it may override. Suppose all refunds over 20,000 cents need a second reviewer. If being outside the refund window must still lead to a decline, the new rule cannot sit ahead of the window check. Write a test for a request that matches both rules, then put the new handler where that test says it belongs. If the only new behaviour is sending large refunds to the same review queue, the current fallback already does that; you may not need a new handler at all.

The pattern is doing its job when you can answer three questions from the code and tests: who gets the first chance to decide, what can be skipped, and what happens when nobody decides. If those answers are harder to find after the refactor, prefer the original conditional until you have a clearer policy boundary.

**Key points**
- Assemble once, pass trusted facts in, and act on the decision outside the chain.
- Test precedence, exact boundaries, fallback, and early termination.
- Add a handler only when it introduces a distinct decision or changes which rule wins.
