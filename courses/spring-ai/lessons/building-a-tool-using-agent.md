# Building a Tool-Using Agent

A customer asks how many units are on order `ORD-10432`. Your support bot looks up the order and answers: three. The model asked for the lookup; your application ran it. So far, you have a useful feature.

Then you add refunds. The model asks for two quotes in one reply, gets confused about which one applies, and requests a refund for zero units. On another request, it asks for the same refund twice. Those are no longer just bad answers: one of the tools can move money.

You keep the lookup and quote, but change who makes the decisions. The model can suggest a refund. Your application decides whether the caller has approval for that exact order and quantity, and whether there is time left to act.

A staff member approves two units at $49.90 each. The application queues one $99.80 refund. If the payment succeeds and the application crashes before recording the receipt, the next delivery attempt recovers the receipt without issuing another refund.

**A tool-using agent is an application that repeatedly asks a model what to do next, runs permitted operations on its behalf, and decides when to stop.**

## The Problem: The Loop Is the Product

A *tool* is an application operation advertised to the model by name, description, and input schema. The schema describes the shape of its JSON arguments. A *tool call* is the model's request to invoke that operation, not an invocation. One response can request several calls, including several calls to the same tool.

A *callback* is the Java object your application invokes to carry out a tool call. A *model turn* is one request to the model and its response. Count those separately: a turn can ask for three callbacks, and a turn with no callbacks can still cost time and tokens. Tokens are the units a provider uses to measure model input and output.

```mermaid
flowchart TD
    Q["Customer question"] --> M["Check deadline and ask the model"]
    M -- "deadline or model failure" --> S["Stop"]
    M -- "response" --> V{"Deadline still valid and exactly one result?"}
    V -- "no" --> S
    V -- "yes" --> C{"Any tool calls?"}
    C -- "no" --> F{"Text is non-null?"}
    F -- "yes" --> A["Return the text"]
    F -- "no" --> S
    C -- "yes" --> B{"Batch fits budgets and all tool names are known?"}
    B -- "no" --> S
    B -- "yes" --> T["Check deadline before each callback and dispatch"]
    T -- "deadline or callback failure" --> S
    T -- "all callbacks succeed" --> H["Append the assistant message and matching results"]
    H --> M
```

1. Before calling the model, the worker checks the deadline. The request includes the conversation and the available tool definitions.
2. After the model responds, the worker checks the deadline again and requires exactly one result. If there are no tool calls, it returns the text if non-null; otherwise it stops.
3. The worker rejects the whole batch if there is no turn left for interpreting results, reported usage has reached the token threshold, the batch exceeds the remaining callback allowance, or any tool name is unknown.
4. The worker checks the deadline before each invocation. An expired deadline stops the loop; a thrown callback exception fails the worker and makes the waiting handler return `STOP`. Neither path sends partial results to the model.
5. If all callbacks succeed, the worker appends the original assistant message and the matching results. The next iteration checks the deadline again before calling the model.

Rejecting an oversized batch avoids arbitrarily running its first few calls. It does not make an accepted batch atomic: if its first callback queues a refund and the second fails, that refund is still queued.

**Key points**
- Count model turns and individual callbacks separately.
- Check an entire batch before dispatch, then check the deadline before each callback.
- Stopping the conversation does not undo work already accepted.

## Turning Methods into Tools

Give the model distinct operations. `findOrder` answers what was purchased. `quoteRefund` calculates an amount without moving money. The write tool, shown later, accepts an order and quantity, but never accepts an amount from the model.

`ToolContext` carries application-supplied values into a callback without exposing them as tool arguments. Here it carries the authenticated caller. The example uses one fixture order owned by `alice`; a real lookup applies the same ownership check in its data access query.

```java
package com.example.agents;

import java.math.BigDecimal;
import org.springframework.ai.chat.model.ToolContext;
import org.springframework.ai.tool.annotation.Tool;
import org.springframework.ai.tool.annotation.ToolParam;

public class OrderTools {

    private static final BigDecimal UNIT_PRICE = new BigDecimal("49.90");

    @Tool(description = "Look up the purchased quantity for one order.")
    public OrderSummary findOrder(
            @ToolParam(description = "Public order ID") String orderId,
            ToolContext context) {
        if (!"alice".equals(context.getContext().get("caller"))
                || !"ORD-10432".equals(orderId)) {
            throw new IllegalArgumentException("Order unavailable");
        }
        return new OrderSummary(orderId, 3);
    }

    @Tool(description = "Calculate a refund quote. Does not issue a refund.")
    public RefundQuote quoteRefund(
            @ToolParam(description = "Public order ID") String orderId,
            @ToolParam(description = "Whole units to refund") int units,
            ToolContext context) {
        OrderSummary order = findOrder(orderId, context);
        if (units < 1 || units > order.quantity()) {
            throw new IllegalArgumentException("Invalid refund quantity");
        }
        return new RefundQuote(orderId, units,
                UNIT_PRICE.multiply(BigDecimal.valueOf(units)), "USD");
    }

    public record OrderSummary(String orderId, int quantity) {}
    public record RefundQuote(String orderId, int units, BigDecimal amount, String currency) {}
}
```

```mermaid
flowchart LR
    M["Model arguments"] --> Q["quoteRefund"]
    C["Server ToolContext"] --> Q
    Q --> O["findOrder checks ownership"]
    O --> U["Check quantity and calculate amount"]
    U --> R["RefundQuote"]
```

1. **Model arguments** supply the order ID and quantity to **quoteRefund**. **Server ToolContext** independently supplies the authenticated caller.
2. **findOrder checks ownership** before returning the purchased quantity to `quoteRefund`.
3. **Check quantity and calculate amount** rejects zero or more than three units and uses the stored price, not a price proposed by the model.
4. **RefundQuote** contains only what the model needs to report. For two units, the result is `99.80 USD`, not permission to issue it.

A schema helps the model form a request; it does not enforce ownership or refund policy. Java argument conversion is not a guarantee that every schema constraint was checked. Validate business rules in application code and keep tool results small: they become input on subsequent turns.

**Key points**
- Advertise distinct operations with names and descriptions that say whether they change state.
- Keep identity out of model arguments and check it even on reads.
- Treat a quote as information, not approval.

## Under the Hood

At startup, the application calls `ToolCallbacks.from(...)` on the tool objects. `MethodToolCallbackProvider` inspects their `@Tool` methods and creates `MethodToolCallback` instances. Each callback holds the target and a `ToolDefinition`: a name, a description, and an input schema generated from the method parameters. `@ToolParam` adds descriptions and requiredness information. `ToolContext` is excluded. The agent stores an immutable list for advertising tools and a name-to-callback map for dispatch. None of that requires a model request.

At runtime, a `Prompt` holds the ordered messages and the `ToolCallingChatOptions`. The provider adapter serializes the messages and tool definitions, not the Java objects or execution context. For OpenAI chat completions, the definitions go in the `tools` array. Building schemas once avoids repeated reflection, not repeated transmission: this implementation sends them on every turn.

```mermaid
sequenceDiagram
    participant A as Agent worker
    participant M as ChatModel
    participant P as Provider
    participant C as Method callback
    participant T as OrderTools
    A->>M: Call with prompt and options
    M->>P: Send messages and schemas
    P-->>M: Return quoteRefund call
    M-->>A: Return ChatResponse
    A->>A: Check batch and deadline
    A->>C: Pass JSON and ToolContext
    C->>T: Invoke quoteRefund
    T-->>C: Return RefundQuote
    C-->>A: Return serialized quote
    A->>A: Append request and results
    A->>M: Call with extended history
    M->>P: Send history and schemas
    P-->>M: Return final text
    M-->>A: Return ChatResponse
```

1. **Agent worker** passes the `Prompt` directly to **ChatModel**. The options advertise the tools; the model does not execute callbacks.
2. **ChatModel** sends the messages and schemas to **Provider**, which replies with a `quoteRefund` call. The adapter returns a `ChatResponse` to **Agent worker**. Its assistant message carries the tool name, the JSON arguments, and a call ID.
3. **Agent worker** checks the batch and deadline before looking up **Method callback** by name. It passes the JSON and the separate `ToolContext`.
4. **Method callback** converts the JSON fields to Java arguments and invokes **OrderTools**. `quoteRefund` runs synchronously on the same worker and returns a `RefundQuote`; the callback serializes it for **Agent worker**.
5. **Agent worker** appends the original assistant message and then a `ToolResponseMessage`. The latter has one result per call, keyed by the provider's call ID so two requests for the same tool do not get confused.
6. **Agent worker** calls **ChatModel** with the extended history. **ChatModel** sends that history and the schemas to **Provider**. The provider returns final text, and the adapter returns a second `ChatResponse`. With no tool calls, the agent takes the text and stops.

In Spring AI 2.1, framework-managed tool execution lives in `ToolCallAdvisor`, a `ChatClient` advisor that wraps model requests. Do not put a `ChatClient` with this advisor inside the bounded loop: the advisor can run callbacks and ask the provider again before your loop sees a response. Calling `ChatModel` directly keeps that advisor out of the path and returns the requested tool calls to your application.

In the framework-managed path, `DefaultToolCallingManager.executeToolCalls` handles a response's tool calls and returns a `ToolExecutionResult` with updated conversation history. The calling layer decides whether to ask the model again or honor a direct-return result. The manager is not a request-wide budget. Our loop dispatches callbacks itself so it can check each invocation. Conversion and invocation errors can throw; this loop stops on them instead of assuming every exception becomes a safe tool message.

### See It Yourself

Set a breakpoint at `MethodToolCallback#call`. Run the stubbed test in the final section and inspect the JSON and the separate `ToolContext`. Then inspect the second captured `Prompt`: the assistant's request precedes the tool result, and their IDs match. This works without logging customer arguments or calling a live model.

**Key points**
- Schema generation happens at registration; sending schemas happens on each model turn.
- Call `ChatModel` directly when your application owns tool dispatch and its budget.
- Keep the assistant request and its matching tool results together in the history.

## Production: Budgets, Approval, and Refund Delivery

### Bound the Request

This loop allows four model invocations, six callbacks, and eight seconds including time in the worker queue. It will not dispatch tools on the last model turn, when there is no turn left to interpret their results. A usage meter also stops further work once reported tokens reach 12,000.

```java
package com.example.agents;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.stream.Collectors;
import org.springframework.ai.chat.messages.Message;
import org.springframework.ai.chat.messages.SystemMessage;
import org.springframework.ai.chat.messages.ToolResponseMessage;
import org.springframework.ai.chat.messages.UserMessage;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.model.ToolContext;
import org.springframework.ai.chat.prompt.Prompt;
import org.springframework.ai.model.tool.ToolCallingChatOptions;
import org.springframework.ai.tool.ToolCallback;

public class BoundedAgent {

    public static final String STOP = "I could not finish. Check refund status before retrying.";

    private final ChatModel model;
    private final ExecutorService workers;
    private final List<ToolCallback> callbacks;
    private final Map<String, ToolCallback> byName;

    public BoundedAgent(ChatModel model, ExecutorService workers, ToolCallback... tools) {
        this.model = model;
        this.workers = workers;
        this.callbacks = List.of(tools);
        this.byName = callbacks.stream().collect(Collectors.toUnmodifiableMap(
                tool -> tool.getToolDefinition().name(), tool -> tool));
    }

    public String run(String question, ToolContext context) {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(8);
        Future<String> work;
        try {
            work = workers.submit(() -> loop(question, context, deadline));
        } catch (RejectedExecutionException busy) {
            return STOP;
        }
        try {
            return work.get(Math.max(0L, deadline - System.nanoTime()), TimeUnit.NANOSECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return STOP;
        } catch (TimeoutException | ExecutionException failed) {
            return STOP;
        } finally {
            work.cancel(true);
        }
    }

    private String loop(String question, ToolContext context, long deadline) {
        var options = ToolCallingChatOptions.builder()
                .toolCallbacks(callbacks)
                .build();

        List<Message> history = new ArrayList<>();
        history.add(new SystemMessage("Report a queued refund as pending, not paid."));
        history.add(new UserMessage(question));
        int remaining = 6;
        long reportedTokens = 0;

        for (int turn = 1; turn <= 4; turn++) {
            if (expired(deadline)) {
                return STOP;
            }
            var response = model.call(new Prompt(List.copyOf(history), options));
            if (expired(deadline) || response.getResults().size() != 1) {
                return STOP;
            }
            var usage = response.getMetadata().getUsage();
            Number total = usage == null ? null : usage.getTotalTokens();
            if (total != null) {
                reportedTokens += total.longValue();
            }
            var assistant = response.getResult().getOutput();
            var calls = assistant.getToolCalls();
            if (calls.isEmpty()) {
                return assistant.getText() == null ? STOP : assistant.getText();
            }
            if (turn == 4 || reportedTokens >= 12_000 || calls.size() > remaining
                    || calls.stream().anyMatch(call -> !byName.containsKey(call.name()))) {
                return STOP;
            }

            remaining -= calls.size(); // Reserve the entire batch before calling any tool.
            var results = new ArrayList<ToolResponseMessage.ToolResponse>();
            for (var call : calls) {
                if (expired(deadline)) {
                    return STOP;
                }
                String output = byName.get(call.name()).call(call.arguments(), context);
                results.add(new ToolResponseMessage.ToolResponse(call.id(), call.name(), output));
            }
            history.add(assistant);
            history.add(ToolResponseMessage.builder().responses(results).build());
        }
        return STOP;
    }

    private static boolean expired(long deadline) {
        return Thread.currentThread().isInterrupted() || deadline - System.nanoTime() <= 0;
    }
}
```

The timed wait limits how long the handler waits for the agent. Cancellation requests an interrupt; it cannot take back a JDBC update or force every HTTP client to stop. Use finite transport and database timeouts so stuck calls do not occupy all workers. Bound provider retries separately: four `ChatModel.call` invocations are not necessarily four network attempts.

The token meter is retrospective. A turn can cross the threshold before usage arrives, and a provider may omit usage. For estimated admission control, tokenize the full next request, including history and schemas, and reserve room for the provider's configured maximum output. For a hard ceiling, admit the request only if you have a conservative upper bound on the provider-counted input, including any provider-added overhead, and an enforced output cap. Do not count just the latest user message. Each turn resends the tool catalog, and each tool result makes later turns larger.

### Consume Approval and Queue the Refund Together

A verified approval is a record written by a trusted staff workflow after authenticating the approver and checking their refund permission. Bind it to the requesting caller, order, quantity, and server-calculated amount and currency. The sample uses a staff-seeded row instead of an approval UI. The agent database role can consume approval but cannot create it.

```sql
create table refund_job (
    approval_id uuid primary key,
    caller text not null,
    order_id text not null,
    units integer not null check (units > 0),
    amount numeric(12,2) not null check (amount > 0),
    currency text not null,
    approved_by text not null,
    expires_at timestamptz not null,
    state text not null default 'APPROVED'
        check (state in ('APPROVED', 'PENDING', 'ISSUED')),
    receipt text
);

create table sandbox_payment (
    refund_key uuid primary key,
    amount numeric(12,2) not null,
    currency text not null,
    receipt text not null default gen_random_uuid()::text
);

grant select, update (state, receipt) on refund_job to agent_app;
grant select, insert, update (refund_key) on sandbox_payment to agent_app;

-- Run as the trusted staff workflow for this approved fixture, not as agent_app.
insert into refund_job
    (approval_id, caller, order_id, units, amount, currency, approved_by, expires_at)
values
    ('00000000-0000-4000-8000-000000000001', 'alice', 'ORD-10432',
     2, 2 * 49.90, 'USD', 'staff-17', now() + interval '10 minutes');
```

```mermaid
stateDiagram-v2
    [*] --> Approved: Staff records approval
    Approved --> Pending: Matching claim commits, with expiry checked against transaction start
    Pending --> Pending: Retry using the same key
    Pending --> Issued: Receipt saved
    Issued --> Issued: Replay reads receipt
```

1. **Approved** begins when staff records intent for a specific caller, order, quantity, and amount.
2. A matching claim consumes **Approved** and produces **Pending** in one database update. A mismatch or an approval already expired at transaction start makes no transition. PostgreSQL's `now()` does not advance during a lock wait, so this predicate does not require the claim to commit before expiry.
3. **Retry using the same key** leaves the job **Pending** until the application has a receipt to save. It does not create another job.
4. **Receipt saved** advances **Pending** to **Issued**.
5. **Replay reads receipt** leaves **Issued** unchanged and returns the stored result to the matching caller.

```java
package com.example.agents;

import java.math.BigDecimal;
import java.util.UUID;
import org.springframework.ai.chat.model.ToolContext;
import org.springframework.ai.tool.annotation.Tool;
import org.springframework.ai.tool.annotation.ToolParam;
import org.springframework.jdbc.core.simple.JdbcClient;

public class RefundTools {

    private final JdbcClient jdbc;

    public RefundTools(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Tool(description = "Queue a matching approved refund. If it is already pending or issued, return its status. Do not use for a read-only status check.")
    public RefundStatus issueRefund(
            @ToolParam(description = "Public order ID") String orderId,
            @ToolParam(description = "Approved whole units to refund") int units,
            ToolContext context) {
        var caller = (String) context.getContext().get("caller");
        var approvalId = (UUID) context.getContext().get("approvalId");
        if (caller == null || approvalId == null || orderId == null || units < 1) {
            throw new SecurityException("Matching approval required");
        }

        // Wrong: SELECT by approval ID, then enqueue in a separate write.
        bind("""
                update refund_job set state = 'PENDING'
                where approval_id = :id and caller = :caller and order_id = :orderId
                  and units = :units and state = 'APPROVED' and expires_at > now()
                """, approvalId, caller, orderId, units).update();

        return bind("""
                select state, amount, currency, receipt from refund_job
                where approval_id = :id and caller = :caller and order_id = :orderId
                  and units = :units and state in ('PENDING', 'ISSUED')
                """, approvalId, caller, orderId, units)
                .query((row, index) -> new RefundStatus(row.getString("state"),
                        row.getBigDecimal("amount"), row.getString("currency"),
                        row.getString("receipt")))
                .optional()
                .orElseThrow(() -> new SecurityException("Matching approval required"));
    }

    private JdbcClient.StatementSpec bind(String sql, UUID id, String caller,
                                          String orderId, int units) {
        return jdbc.sql(sql).param("id", id).param("caller", caller)
                .param("orderId", orderId).param("units", units);
    }

    public record RefundStatus(String state, BigDecimal amount, String currency, String receipt) {}
}
```

PostgreSQL serializes competing updates to the same row. Only the first matching update can consume `APPROVED`; the next can read `PENDING` or `ISSUED` without creating work. Expiry prevents a new claim, not an authorized read of an already accepted refund. The tool returns the amount frozen at approval and reports current state, not whether this happened to be the first invocation. For multiple approvals against one order, the staff workflow must also reserve remaining refundable units and enforce one approval per logical refund.

### Make Delivery Safe After a Crash

An *idempotency key* identifies one logical operation across delivery attempts. The job stores that key before delivery: it is the approval ID. The pending job acts as an *outbox*, a durable record of work to send outside the application. A separate worker delivers it even if the original HTTP request has ended.

```java
package com.example.agents;

import java.math.BigDecimal;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
public class RefundDelivery {

    private final JdbcClient jdbc;

    public RefundDelivery(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Scheduled(fixedDelay = 1_000)
    public void deliverOne() {
        jdbc.sql("""
                select approval_id, amount, currency from refund_job
                where state = 'PENDING' order by approval_id limit 1
                """).query((row, index) -> new Payment(row.getObject("approval_id", UUID.class),
                        row.getBigDecimal("amount"), row.getString("currency")))
                .optional().ifPresent(this::deliver);
    }

    private void deliver(Payment payment) {
        String receipt = jdbc.sql("""
                insert into sandbox_payment (refund_key, amount, currency)
                values (:key, :amount, :currency)
                on conflict (refund_key) do update set refund_key = excluded.refund_key
                where sandbox_payment.amount = excluded.amount
                  and sandbox_payment.currency = excluded.currency
                returning receipt
                """)
                .param("key", payment.key()) // Never generate a new key on retry.
                .param("amount", payment.amount()).param("currency", payment.currency())
                .query(String.class).single();

        jdbc.sql("""
                update refund_job set state = 'ISSUED', receipt = :receipt
                where approval_id = :key and state = 'PENDING'
                """).param("receipt", receipt).param("key", payment.key()).update();
    }

    private record Payment(UUID key, BigDecimal amount, String currency) {}
}
```

The sandbox table stands in for the payment provider; it does not move real money. With autocommit and no surrounding transaction, its unique-key write commits separately from the job update. If the worker dies between them, the next attempt hits the same key and returns the original receipt. To watch this, stop the process after `.single()` returns, then restart it and check that the job reaches `ISSUED` with the existing sandbox receipt.

In production, send the stable key and the same payment payload to a provider that honors idempotency. A timeout is not evidence that payment failed. If the provider's key retention period has expired, or it cannot deduplicate requests, reconcile the original payment before retrying; a local unique constraint alone cannot prevent a second external payment. Add backoff and alerting so one failing job cannot monopolize the delivery worker.

**Key points**
- A timed wait bounds the response; downstream timeouts protect worker capacity.
- Consume approval and create durable work in the same database action.
- Retry payment with the original persisted key and payload, not a fresh key.

## What a Tool-Using Agent Is NOT

```mermaid
flowchart LR
    A["Tool-using loop"] --> P["Selects the next call"]
    A --> S["Asks application code to authorize"]
    A --> W["Starts independent operations"]
```

1. **Selects the next call** means the **Tool-using loop** can choose from current information without building a plan.
2. **Asks application code to authorize** means the model can request a refund but cannot grant one.
3. **Starts independent operations** means a later failure in the loop cannot roll back an earlier committed update.

### It Is Not a Planner

This agent chooses from the current conversation. It has no explicit plan with steps, dependencies, and completion criteria. If the business requires a fixed sequence, put that sequence in application code.

### It Is Not a Security Boundary

The system message helps the model describe refunds accurately. It does not authorize them. A valid-looking approval ID is only a reference until the application matches it against trusted state and the authenticated caller.

### It Is Not a Transaction

A failed final model call does not reverse an accepted refund. Do not hold a database transaction across model turns: slow model responses would hold connections and locks while other requests wait. Return the stored job status when the conversation leaves the outcome unclear.

**Key points**
- Use application code for mandatory steps.
- Treat every model tool request as untrusted input.
- Recover from durable operation state, not from the chat transcript.

## Putting It All Together

In a Boot app scanning `com.example.agents`, use `spring-boot-starter-webmvc`, `spring-boot-starter-security`, `spring-boot-starter-jdbc`, and the PostgreSQL driver. Import `org.springframework.ai:spring-ai-bom` at `2.1.0` and add `spring-ai-starter-model-openai`. Provision `agent_app` separately from the schema owner and apply the SQL as the owner. The demo uses Boot's authenticated user; supply a valid CSRF token on the POST when CSRF protection is enabled.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/support
    username: agent_app
    password: ${AGENT_DB_PASSWORD}
  security:
    user:
      name: alice
      password: ${SUPPORT_PASSWORD}
  ai:
    openai:
      api-key: ${OPENAI_API_KEY}
      chat:
        options:
          model: ${AGENT_MODEL}
```

```java
package com.example.agents;

import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.support.ToolCallbacks;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.scheduling.annotation.EnableScheduling;

@Configuration(proxyBeanMethods = false)
@EnableScheduling
public class AgentConfiguration {

    @Bean(destroyMethod = "shutdownNow")
    ExecutorService agentWorkers() {
        return new ThreadPoolExecutor(8, 8, 0, TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(16));
    }

    @Bean
    BoundedAgent boundedAgent(ChatModel model, ExecutorService agentWorkers, JdbcClient jdbc) {
        return new BoundedAgent(model, agentWorkers,
                ToolCallbacks.from(new OrderTools(), new RefundTools(jdbc)));
    }
}
```

```java
package com.example.agents;

import java.security.Principal;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import org.springframework.ai.chat.model.ToolContext;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class SupportController {

    private final BoundedAgent agent;

    public SupportController(BoundedAgent agent) {
        this.agent = agent;
    }

    @PostMapping("/support/ask")
    public Map<String, String> ask(Principal principal, @RequestBody Ask body) {
        if (principal == null) {
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        }
        if (body.question() == null || body.question().isBlank()
                || body.question().length() > 2_000) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }

        Map<String, Object> context = new HashMap<>();
        context.put("caller", principal.getName()); // Authenticated identity, not request JSON.
        if (body.approvalId() != null) {
            context.put("approvalId", body.approvalId());
        }
        return Map.of("answer", agent.run(body.question(), new ToolContext(Map.copyOf(context))));
    }

    public record Ask(String question, UUID approvalId) {}
}
```

```mermaid
flowchart LR
    H["Authenticated POST"] --> C["SupportController"]
    C --> A["BoundedAgent"]
    A --> W["RefundTools"]
    W --> J["Pending refund row"]
    J --> D["RefundDelivery"]
    D --> R["Stored receipt"]
```

1. **Authenticated POST** reaches **SupportController** with an authenticated principal and, optionally, an approval reference from the browser.
2. **SupportController** passes the identity and reference to **BoundedAgent** in `ToolContext`. The reference is not trusted merely because it came from the browser.
3. **BoundedAgent** can dispatch **RefundTools** only within its budgets. The tool checks the full approval binding and can commit a **Pending refund row**.
4. **RefundDelivery** processes that row independently of the request. A **Stored receipt** records completion and is available on an authorized replay.

Test the loop without a provider by stubbing `ChatModel`. The first test verifies two turns and the tool result sent back. The second supplies seven calls in one response and verifies that not even the first callback runs.

```java
package com.example.agents;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.ai.chat.messages.AssistantMessage;
import org.springframework.ai.chat.messages.ToolResponseMessage;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.model.ChatResponse;
import org.springframework.ai.chat.model.Generation;
import org.springframework.ai.chat.model.ToolContext;
import org.springframework.ai.chat.prompt.Prompt;
import org.springframework.ai.model.tool.ToolCallingChatOptions;
import org.springframework.ai.support.ToolCallbacks;
import org.springframework.ai.tool.ToolCallback;
import org.springframework.ai.tool.definition.ToolDefinition;

class BoundedAgentTest {

    private final ToolContext context = new ToolContext(Map.of("caller", "alice"));

    @Test
    void sendsToolResultBackBeforeReturningText() {
        ChatModel model = mock(ChatModel.class);
        when(model.call(any(Prompt.class))).thenReturn(
                withCalls(List.of(orderCall("call-1"))),
                new ChatResponse(List.of(new Generation(new AssistantMessage("Three units.")))));

        try (var workers = Executors.newSingleThreadExecutor()) {
            var agent = new BoundedAgent(model, workers, ToolCallbacks.from(new OrderTools()));
            assertEquals("Three units.", agent.run("How many units did I buy?", context));
        }

        var prompts = ArgumentCaptor.forClass(Prompt.class);
        verify(model, times(2)).call(prompts.capture());
        var options = (ToolCallingChatOptions) prompts.getAllValues().getFirst().getOptions();
        assertEquals(List.of("findOrder", "quoteRefund"), options.getToolCallbacks().stream()
                .map(tool -> tool.getToolDefinition().name()).sorted().toList());
        var result = (ToolResponseMessage) prompts.getValue().getInstructions().getLast();
        assertEquals("call-1", result.getResponses().getFirst().id());
    }

    @Test
    void rejectsOversizedBatchBeforeDispatch() {
        ChatModel model = mock(ChatModel.class);
        ToolCallback callback = mock(ToolCallback.class);
        when(callback.getToolDefinition()).thenReturn(ToolDefinition.builder()
                .name("findOrder").description("Find an order").inputSchema("{}").build());
        var calls = IntStream.rangeClosed(1, 7).mapToObj(index -> orderCall("call-" + index)).toList();
        when(model.call(any(Prompt.class))).thenReturn(withCalls(calls));

        try (var workers = Executors.newSingleThreadExecutor()) {
            var agent = new BoundedAgent(model, workers, callback);
            assertEquals(BoundedAgent.STOP, agent.run("Find my order", context));
        }

        verify(callback, never()).call(any(String.class), any(ToolContext.class));
        verify(model).call(any(Prompt.class));
    }

    private static AssistantMessage.ToolCall orderCall(String id) {
        return new AssistantMessage.ToolCall(id, "function", "findOrder",
                "{\"orderId\":\"ORD-10432\"}");
    }

    private static ChatResponse withCalls(List<AssistantMessage.ToolCall> calls) {
        var message = AssistantMessage.builder().content("").toolCalls(calls).build();
        return new ChatResponse(List.of(new Generation(message)));
    }
}
```

The next integration checks are different from a model test: race two claims against PostgreSQL, try the same approval as another caller or for a different quantity, and interrupt delivery after the sandbox records payment. Assert the job state and receipt, not what the model says happened.

**Key points**
- Pass trusted identity explicitly across the worker boundary.
- Stub model responses to test message order, callback limits, and stop behavior.
- Test refund correctness against durable state and the crash window.
