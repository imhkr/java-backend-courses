# Synchronous vs Asynchronous Communication

A customer places an order. The order service needs to coordinate payment, inventory, and notifications, but those capabilities belong to other services. A network call between services is not like calling a method in the same process: it can be slow, fail, or time out.

If checkout calls all three services over HTTP before responding, the customer waits for every call. That can be a reasonable choice when each response is required before the order can proceed. It is a poor choice when a delayed email should not prevent checkout.

A different design returns after accepting the order and hands later work to background consumers. That can reduce how long the customer waits, but it changes what “accepted” means: processing may not be complete, and the system must handle messages that are delayed or retried.

Neither choice is automatically better. The right choice depends on what the caller needs to know now, what may happen later, and what guarantees the business requires.

**Synchronous communication makes the caller wait for a response; asynchronous communication lets the caller continue after handing work to another component, without waiting for that work to finish.**

## The Coupling Trap in Distributed Systems

A synchronous HTTP request creates temporal coupling: the caller needs the receiver to be reachable and responsive while the request is in progress. If the order service needs successful responses from payment and inventory before it can confirm an order, trouble in either dependency can prevent confirmation. A slow dependency can also keep the caller’s request, connection, and other resources occupied.

The dependencies matter only if the operation requires them. An optional notification service should not usually be part of the critical checkout path. If all services in a chain must succeed, and their failures are independent, the chain’s availability is approximately the product of their individual availabilities. Real failures are not always independent, so treat this as a model for reasoning, not a prediction.

```mermaid
flowchart LR
    C["Checkout request"] --> O["Order service"]
    O --> P["Payment service"]
    O --> I["Inventory service"]
    O --> N["Notification service"]
```

This flow shows why a synchronous dependency should be on the critical path only when its answer is needed to make the current decision.

An asynchronous design can reduce temporal coupling between a producer and its consumers. The order service hands a message to a broker; consumers can process it later, including after a temporary outage. That does not remove every dependency: the producer still needs the broker to accept the message, and consumers still need their own dependencies. Nor does publishing an event guarantee that every consumer has finished when the producer responds.

There is also a difference in topology coupling. An HTTP caller targets a service endpoint, often through a stable name or load balancer rather than a particular machine. A message producer targets a broker destination such as a topic or queue. Consumers may be hidden from the producer, but the message schema, destination, and delivery expectations are still part of the contract.

## How the Two Models Work

### Synchronous request and response

In a typical synchronous HTTP exchange, the caller sends a request and waits for a response or an error. With Spring’s `RestClient`, the call is synchronous from the caller’s perspective. A timeout limits how long the caller waits; it does not prove that the remote operation stopped. The remote service may still be processing the request after the caller has timed out.

```mermaid
sequenceDiagram
    participant C as Order service
    participant P as Payment service
    C->>P: POST payment request
    Note over C: Waits for a response or timeout
    P-->>C: Payment result
    Note over C: Continues using the result
```

The caller waits for the payment service’s response before deciding what to do next.

A timeout is important, but it is not a complete failure strategy. Retrying a payment request can create a second charge if the first request succeeded but its response was lost. Operations that may be retried need an appropriate idempotency strategy, and retries should be limited and considered alongside the dependency’s capacity.

### Asynchronous handoff

In asynchronous messaging, the producer sends a message to an intermediary or local dispatcher and does not wait for the consumer’s business processing to finish. A broker can buffer work while a consumer is unavailable, but whether a message is durable depends on the broker, its configuration, and the acknowledgement and persistence settings.

```mermaid
sequenceDiagram
    participant O as Order service
    participant B as Message broker
    participant I as Inventory consumer
    O->>B: Publish order event
    B-->>O: Acknowledgement
    Note over O: Returns without waiting for inventory
    B->>I: Deliver event later
    I-->>B: Acknowledge processing
```

The broker acknowledgement represents the broker’s configured acceptance guarantee, not proof that inventory processing has completed.

Messages can be delivered more than once, arrive later than expected, or fail repeatedly. Consumers should be designed for those possibilities. An asynchronous workflow also needs a way for clients or other services to learn the eventual outcome, such as a status resource or a later notification.

## Implementing Both Approaches in Spring

The example below uses `RestClient` for a synchronous payment call. For the asynchronous path, it uses Spring application events with an `@Async` listener. This illustrates asynchronous handoff inside one application; it is **not** a message broker and does not provide durable delivery. A production broker adapter would need to meet the system’s delivery and persistence requirements.

The examples use the `spring-boot-starter-webmvc` and `spring-boot-starter-restclient` starters. Each Java block is a separate source file in the same package.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableAsync;

@SpringBootApplication
@EnableAsync
public class OrderApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderApplication.class, args);
    }
}
```

`@EnableAsync` allows Spring to run the annotated event listener on a task executor rather than on the publishing thread.

```java
package com.example.orders;

import java.math.BigDecimal;
import java.util.UUID;

public record CreateOrderRequest(String customerId, BigDecimal amount) {
}

record PaymentRequest(UUID orderId, String customerId, BigDecimal amount) {
}

record PaymentResponse(String paymentId, String status) {
}

record OrderResponse(UUID orderId, String status, BigDecimal amount) {
}

record OrderSubmittedEvent(UUID orderId, String customerId, BigDecimal amount) {
}
```

The records keep the example’s request, response, and event data explicit. In a larger application, give externally exchanged messages deliberate schema and compatibility rules.

```java
package com.example.orders;

import java.util.Objects;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public class PaymentClient {

    private final RestClient restClient;

    public PaymentClient(
            RestClient.Builder builder,
            @Value("${services.payment.url}") String paymentUrl) {
        this.restClient = builder.baseUrl(paymentUrl).build();
    }

    public PaymentResponse process(PaymentRequest request) {
        PaymentResponse response = this.restClient.post()
                .uri("/payments")
                .contentType(MediaType.APPLICATION_JSON)
                .body(request)
                .retrieve()
                .body(PaymentResponse.class);

        return Objects.requireNonNull(response, "Payment service returned an empty body");
    }
}
```

`RestClient` makes a synchronous request here. Configure suitable connection and response timeouts for the chosen request factory in a real application; a timeout is part of the dependency’s failure policy, not a guarantee that remote work has stopped.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;

@Service
public class OrderService {

    private final PaymentClient paymentClient;
    private final ApplicationEventPublisher eventPublisher;

    public OrderService(
            PaymentClient paymentClient,
            ApplicationEventPublisher eventPublisher) {
        this.paymentClient = paymentClient;
        this.eventPublisher = eventPublisher;
    }

    public OrderResponse createSynchronously(CreateOrderRequest request) {
        UUID orderId = UUID.randomUUID();
        PaymentResponse payment = this.paymentClient.process(
                new PaymentRequest(orderId, request.customerId(), request.amount()));

        String status = "CONFIRMED".equalsIgnoreCase(payment.status())
                ? "PAYMENT_CONFIRMED"
                : "PAYMENT_DECLINED";

        return new OrderResponse(orderId, status, request.amount());
    }

    public OrderResponse submitAsynchronously(CreateOrderRequest request) {
        UUID orderId = UUID.randomUUID();
        this.eventPublisher.publishEvent(
                new OrderSubmittedEvent(orderId, request.customerId(), request.amount()));

        return new OrderResponse(orderId, "PENDING", request.amount());
    }
}
```

The synchronous method uses the payment result before returning. The asynchronous method returns a pending response after publishing an in-process event; this example does not save the order or provide a status lookup.

```java
package com.example.orders;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Component;
import org.springframework.context.event.EventListener;

@Component
public class OrderSubmittedListener {

    private static final Logger log =
            LoggerFactory.getLogger(OrderSubmittedListener.class);

    @Async
    @EventListener
    public void handle(OrderSubmittedEvent event) {
        log.info("Handling submitted order {}", event.orderId());
    }
}
```

The listener runs asynchronously relative to the publisher, but a log statement is only a demonstration of handling. It does not stand in for durable broker delivery or actual inventory processing.

```java
package com.example.orders;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/orders")
public class OrderController {

    private final OrderService orderService;

    public OrderController(OrderService orderService) {
        this.orderService = orderService;
    }

    @PostMapping("/sync")
    public ResponseEntity<OrderResponse> createSynchronously(
            @RequestBody CreateOrderRequest request) {
        return ResponseEntity.status(HttpStatus.CREATED)
                .body(this.orderService.createSynchronously(request));
    }

    @PostMapping("/async")
    public ResponseEntity<OrderResponse> submitAsynchronously(
            @RequestBody CreateOrderRequest request) {
        return ResponseEntity.status(HttpStatus.ACCEPTED)
                .body(this.orderService.submitAsynchronously(request));
    }
}
```

A `202 Accepted` response says the request was accepted for processing; it does not say processing succeeded. For the in-process demonstration, even acceptance is not durable across a process crash.

```yaml
server:
  port: 8080

spring:
  application:
    name: order-service

services:
  payment:
    url: http://localhost:8081
```

## Production Concerns and Choosing a Model

Use synchronous communication when the caller needs an answer before it can take the next step: for example, when checkout must show whether payment was authorized. Keep the critical path small, set timeouts, and decide how errors and safe retries should work.

Use asynchronous communication when work can finish later, when consumers should be able to catch up after an outage, or when one event needs to trigger independent downstream work. A broker can smooth bursts only within its capacity and configured retention. Monitor queue depth and processing delay so that “accepted” does not conceal a backlog that is growing without bound.

A major risk in a real asynchronous workflow is the dual-write problem. If a service commits an order to its database and then publishes an event, a crash between those actions can leave the database updated without the event, or the event published without the intended database change. A transactional outbox is one way to coordinate reliable publication with a local database transaction; it is a separate production pattern, not something the in-process example implements.

Consumers also need to handle duplicate delivery safely. If processing fails, redelivery may be appropriate, but endless retries can block progress or create a growing backlog. Define what happens to messages that cannot be processed, and make the resulting failures visible to operators.

```mermaid
flowchart LR
    U["Client"] -->|"Submit order"| O["Order service"]
    O -->|"202 Accepted"| U
    O -.->|"Later event handling"| W["Background consumer"]
    W -.->|"Updates order state"| D["Order database"]
    U -->|"Check status later"| O
```

The client receives an acknowledgement before background processing finishes, so the application needs a way to report the later status.

Choose based on the business contract, not on a blanket rule that all writes should be asynchronous. A synchronous call is simpler when immediate feedback is necessary. An asynchronous workflow can isolate downstream processing, but it adds eventual consistency, delivery concerns, and a need to communicate progress or failure.

## What Synchronous vs Asynchronous Communication Is NOT

### It Is Not Platform Threads vs Virtual Threads

A virtual thread can make blocking work more economical for the calling application, but it does not change the request’s meaning. A synchronous HTTP call still waits for a remote response and still depends on the remote service being reachable.

### It Is Not Fast vs Slow

A broker adds a hop and processing overhead; it is not automatically faster than HTTP. Asynchronous communication is useful when the caller need not wait for completion, not because every message will be processed sooner.

### It Is Not an All-or-Nothing Choice

A system can use synchronous calls for decisions that require immediate answers and asynchronous messages for later work. Keep each interaction’s completion contract clear: what has happened when the caller gets a response, and what may still be pending?

## Putting It All Together

Synchronous communication is a direct request-and-response interaction. It is useful when the caller needs the result now, but it ties the current operation to the downstream service’s response time and availability.

Asynchronous communication separates the producer’s handoff from the consumer’s completion. It can let consumers process work later, but it does not by itself guarantee durable delivery, successful processing, or immediate consistency. Those guarantees depend on the messaging infrastructure and the application’s design.

For each service interaction, ask what decision the caller must make, what it means to accept the work, and how the system will expose eventual outcomes. Then choose the communication model—and the delivery guarantees—that match those answers.
