# Sending Email and Notifications

A buyer confirms order `9e4d`. Your service updates the order, then calls an email relay before it commits the database transaction. The relay is a server that accepts mail over SMTP, the Simple Mail Transfer Protocol, and takes responsibility for forwarding it.

On Monday, the relay stops responding. Requests wait on the network while holding database connections and order locks. On Tuesday, the relay accepts a message, but the database commit fails. The buyer gets a confirmation for an order your system still considers pending.

Move the email call out of the order transaction. The transaction now saves the order and a pending email together. A worker, a task that runs separately from the order request, picks up the saved email after the commit and sends it.

The order request can now report that the order is confirmed without claiming that email reached the buyer. If the relay is down, pending emails remain in the database. Email is one delivery channel, or route to the recipient; a message shown inside your application is another.

**A notification is a request to tell a recipient about a business event through a chosen delivery channel.**

## Give Notifications Their Own Boundary

The order code knows when a confirmation is warranted and which buyer owns the order. It does not need to know the relay host, how to encode a subject line, or whether a network failure is worth retrying. Those decisions change for different reasons. Keeping them apart lets you change the mail provider without changing what it means to confirm an order.

An *outbox* is a database table of pending work written in the same transaction as the business change that creates it. In this example, one row means “send a confirmation email for this order to this recipient.” The worker reads the row and calls an email *adapter*, a class that translates an application request into the types and operations of an external system.

```mermaid
flowchart LR
    Order["Confirm order"] --> Outbox["Outbox row"]
    Outbox --> Worker["Delivery worker"]
    Worker --> Adapter["Email adapter"]
    Adapter --> Relay["SMTP relay"]
```
1. **Confirm order** changes the order from pending to confirmed and creates the **Outbox row** in the same transaction. Either both writes commit or neither does.
2. The **Outbox row** holds the order ID and the recipient address. Once committed, it can be read by the **Delivery worker**, even after an application restart.
3. The **Delivery worker** takes responsibility for the row and calls the **Email adapter**. The worker owns retry decisions; the adapter owns message creation and the network call.
4. The **Email adapter** submits the message to the **SMTP relay**. A successful submission is evidence that the relay accepted it, not that the buyer received it.

Use a business-specific value for the request. `OrderConfirmationNotice` names the reason for sending and carries the minimum data the adapter needs. It has no Spring or Jakarta Mail imports.

```java
package com.example.notifications;

import java.util.UUID;

public record OrderConfirmationNotice(UUID orderId, String recipientEmail) {
}
```

`NotificationSender` is the interface the worker calls. A normal return means the adapter completed its submission; it does not mean the recipient has seen anything.

```java
package com.example.notifications;

public interface NotificationSender {

    void send(OrderConfirmationNotice notice);
}
```

This example always chooses email for an order confirmation and reads the address from the stored order. It does not accept an arbitrary destination in the confirmation command. Treat a checkout confirmation differently from a promotional message: the reason for contacting the buyer, the rules for selecting recipients, and the consequences of dropping a message differ.

Do not start by building one interface that accepts any payload for email, text messages, and in-app messages. If a second channel is needed, decide which channels to use before writing the work. Give each selected channel its own delivery record so an email retry does not resend an in-app message that already succeeded.

**Key points**
- Order code decides what to communicate; the adapter decides how to submit it.
- Write the outbox row in the same transaction as the order change.
- Track delivery work separately for each selected channel.

## Build the Email Adapter

Spring’s `JavaMailSender` creates and sends Jakarta Mail messages. A MIME message is an email with headers and a body whose format and encoding are described in the message itself. Use a plain-text body for this confirmation: it is enough to convey the order ID without adding HTML rendering, links, or attachments.

The mail starter supplies Spring’s mail integration and a Jakarta Mail implementation. The JDBC starter and PostgreSQL driver support the order and outbox example. This application does not need a web server to run its worker.

```xml
<project>
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>notifications</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-mail</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jdbc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.postgresql</groupId>
            <artifactId>postgresql</artifactId>
            <scope>runtime</scope>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

This `application.yml` assumes an authenticated relay on port `587`. STARTTLS upgrades an existing SMTP connection to TLS, which encrypts the network traffic. Require the upgrade and check the server’s certificate identity. Use a sender address the relay authorizes, and supply both sets of credentials from outside source control.

```yaml
spring:
  datasource:
    url: "${ORDERS_JDBC_URL}"
    username: "${ORDERS_DB_USER}"
    password: "${ORDERS_DB_PASSWORD}"
  mail:
    host: "${SMTP_HOST}"
    port: 587
    username: "${SMTP_USERNAME}"
    password: "${SMTP_PASSWORD}"
    default-encoding: UTF-8
    test-connection: false
    properties:
      "[mail.smtp.auth]": "true"
      "[mail.smtp.starttls.enable]": "true"
      "[mail.smtp.starttls.required]": "true"
      "[mail.smtp.ssl.checkserveridentity]": "true"
      "[mail.smtp.connectiontimeout]": "2000"
      "[mail.smtp.timeout]": "5000"
      "[mail.smtp.writetimeout]": "5000"

app:
  notifications:
    from: "${NOTIFICATIONS_FROM}"
```

The bracketed keys keep the dotted provider property names intact. The three timeout values are milliseconds for socket connection, read, and write operations. They are example budgets, not a seven- or twelve-second deadline for the whole send: an SMTP submission involves multiple operations. Configuring only the hostname and credentials leaves the provider’s timeout defaults in effect; choose explicit values before putting the worker under load.

```mermaid
flowchart LR
    Notice["Confirmation notice"] --> Adapter["Email adapter"]
    Adapter --> Message["MIME message"]
    Message --> Sender["JavaMailSender"]
    Sender --> Relay["SMTP relay"]
```
1. The **Confirmation notice** supplies a stored recipient and order ID to the **Email adapter**.
2. The **Email adapter** creates a **MIME message** with a configured sender, a `To` entry from the stored address, a fixed subject, and a plain-text body. If the product requires exactly one mailbox, reject address groups when collecting the address; syntax validation alone does not do that.
3. The **MIME message** goes to **JavaMailSender** only after preparation succeeds. Malformed address syntax fails before the adapter attempts submission.
4. **JavaMailSender** uses the configured transport to submit the message to the **SMTP relay**, blocking until the call returns or fails.

```java
package com.example.notifications;

import jakarta.mail.MessagingException;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.mail.MailPreparationException;
import org.springframework.mail.javamail.JavaMailSender;
import org.springframework.mail.javamail.MimeMessageHelper;
import org.springframework.stereotype.Component;

@Component
public class SmtpNotificationSender implements NotificationSender {

    private final JavaMailSender mailSender;
    private final String from;

    public SmtpNotificationSender(
            JavaMailSender mailSender,
            @Value("${app.notifications.from}") String from) {
        this.mailSender = mailSender;
        this.from = from;
    }

    @Override
    public void send(OrderConfirmationNotice notice) {
        var message = mailSender.createMimeMessage();

        try {
            var helper = new MimeMessageHelper(message);
            helper.setValidateAddresses(true);
            helper.setFrom(from);
            helper.setTo(notice.recipientEmail());
            helper.setSubject("Order confirmed");
            helper.setText("Your order " + notice.orderId() + " is confirmed.", false);
        } catch (MessagingException failure) {
            throw new MailPreparationException("Could not prepare order confirmation", failure);
        }

        mailSender.send(message);
    }
}
```

Address validation checks syntax, not ownership or mailbox existence. Verify the address at the point where the application collects it. Keep the message short and exclude payment details or other sensitive data the recipient can retrieve after signing in. Email can be forwarded or retained outside the systems you control.

**Key points**
- Use `JavaMailSender` at the email boundary, not inside order logic.
- Configure TLS, certificate identity checking, and socket timeouts explicitly.
- Build a fresh message for each attempt and keep preparation failures distinct from submission failures.

## Under the Hood

At startup, Boot’s `MailSenderAutoConfiguration` can supply a sender because the mail classes and `spring.mail.host` are present and the application has not supplied its own `MailSender`. Boot binds `spring.mail` into `MailProperties` and configures a `JavaMailSenderImpl`. It passes the provider settings as a Java `Properties` object. Spring injects that sender and the configured `from` value when it constructs `SmtpNotificationSender`.

The sender bean is not an open connection. With `test-connection` set to `false`, startup does not probe the relay through Boot’s mail connection validator. Starting the application proves that Spring assembled the adapter, not that the relay is reachable or that its credentials work. Turning the check on changes that dependency: a relay outage can then prevent startup.

The scheduled delivery runs on a scheduler thread, not inline in the order confirmation call. By the time the worker calls `send`, its database claim has committed. That distinction matters: a slow relay occupies a worker, but it does not keep the order transaction or the claim’s row lock open.

```mermaid
sequenceDiagram
    participant W as Worker
    participant A as Adapter
    participant S as Sender
    participant T as Transport
    participant R as Relay
    W->>A: Send notice
    A->>S: createMimeMessage
    S-->>A: Return fresh message
    A->>A: Fill headers and body
    A->>S: send message
    S->>S: connectTransport obtains Transport from Session
    S->>T: connect
    T->>R: Connect, negotiate STARTTLS, and authenticate over TLS
    R-->>T: Authentication succeeds
    T-->>S: connect returns normally
    S->>S: connectTransport returns Transport to doSend
    S->>S: Set sent date if absent, save changes, and collect recipients
    S->>T: sendMessage with recipients
    T->>R: Submit envelope and message
    R-->>T: Accept message
    T-->>S: Return from sendMessage
    S->>T: Close transport
    T-->>S: Return from close
    S-->>A: Return from send
    A-->>W: Report success
```
1. **Worker** calls **Adapter** with the notice reconstructed from the claimed row. The call is synchronous on the scheduler thread.
2. **Adapter** calls `createMimeMessage` on **Sender**. `JavaMailSenderImpl` gets a Jakarta Mail `Session`, creating it on first use from the provider properties if needed. The session holds configuration and provider information; it is not a connected socket.
3. **Sender** returns a fresh `SmartMimeMessage` associated with that session. The message carries default encoding information, which `MimeMessageHelper` can use. The sender is shared; the mutable message belongs to this attempt.
4. **Adapter** uses `MimeMessageHelper` to set the sender, recipient, subject, and body. If those operations throw `MessagingException`, the adapter wraps it in `MailPreparationException` without calling `send`. The catch block does not wrap unchecked exceptions.
5. **Adapter** passes the prepared message to **Sender**. `JavaMailSenderImpl` enters `doSend`, the method that manages transport use for the submission.
6. **Sender** obtains a Jakarta Mail `Transport` from the session for the configured protocol and connects it. **Transport** opens a socket to **Relay**, negotiates STARTTLS, and authenticates on the secured connection. **Relay** allows submission, and the connected **Transport** returns control to **Sender**.
7. **Sender** sets the sent date if needed, calls `saveChanges` to finalize the message headers, and collects the recipient addresses. It passes the message and the address array to `Transport.sendMessage`.
8. **Transport** sends the SMTP envelope and then the message to **Relay**. The envelope specifies where the mail goes using commands such as `MAIL FROM` and `RCPT TO`; the message itself contains the headers and body. It is the positive reply after the message data, not a positive reply to `RCPT TO`, that establishes acceptance.
9. **Relay** accepts the message, and **Transport** returns from `sendMessage`. **Sender** closes **Transport** and receives control back. The example submits one message per call; caching the session does not keep this transport connected for the next job.
10. **Sender** returns to **Adapter**, and **Adapter** returns to **Worker**. Only then does the worker try to record `ACCEPTED` in PostgreSQL.

Failures do not all mean the same thing. If authentication fails, `JavaMailSenderImpl` can throw `MailAuthenticationException`. Submission failures can surface as `MailSendException`, which can carry failures for individual messages. A timeout waiting for the final reply is different from a definite rejection: the relay may have accepted the message and the client may have missed the reply. Even closing the transport can fail after acceptance.

### See It Yourself

With a relay you control, set breakpoints at `JavaMailSenderImpl.createMimeMessage`, `JavaMailSenderImpl.connectTransport`, and the `transport.sendMessage` call inside `JavaMailSenderImpl.doSend`. Start the application without a pending row: the sender bean exists, but those breakpoints do not fire. Confirm a test order and follow one attempt. Inspect the thread name and the recipient count without dumping the message or credentials. Stop on the worker’s acceptance update to see that it happens after the mail call returns.

**Key points**
- Startup builds and wires the sender; submission opens the network connection.
- A Jakarta Mail session holds configuration, while a transport performs the SMTP conversation.
- An exception during submission or close does not always prove that the relay rejected the message.

## Make Delivery Recoverable

Start with the tempting design. In this counterexample, assume `InlineOrderConfirmation` is registered as a Spring bean and called through its transaction proxy. With the default `REQUIRED` propagation, the proxy starts a transaction if none exists or joins the existing one. Either way, SMTP runs before that transaction commits. Do not register this variant in the example application.

```java
package com.example.notifications;

import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;

public class InlineOrderConfirmation {

    private final JdbcTemplate jdbc;
    private final NotificationSender sender;

    public InlineOrderConfirmation(JdbcTemplate jdbc, NotificationSender sender) {
        this.jdbc = jdbc;
        this.sender = sender;
    }

    @Transactional
    public boolean confirm(UUID orderId) {
        var recipients = jdbc.query("""
                UPDATE orders
                SET status = 'CONFIRMED'
                WHERE id = ? AND status = 'PENDING'
                RETURNING recipient_email
                """, (result, rowNumber) -> result.getString(1), orderId);

        if (recipients.isEmpty()) {
            return false;
        }

        sender.send(new OrderConfirmationNotice(orderId, recipients.getFirst())); // Wrong: SMTP runs before commit.
        return true;
    }
}
```

The SQL has run when `send` starts, but the transaction has not committed. `JdbcTemplate` uses the connection associated with the transaction on the current thread. A slow send extends the time that connection and the order lock stay occupied. A mail exception is unchecked and can roll back the order by default; a successful send cannot be rolled back if the later database commit fails.

Create these tables before running the correct implementation. The example permits one confirmation email per order, so the order ID is also the outbox primary key. `failures` counts failures the worker actually recorded; it does not count claims or crashes.

```sql
CREATE TABLE orders (
    id uuid PRIMARY KEY,
    recipient_email text NOT NULL,
    status text NOT NULL CHECK (status IN ('PENDING', 'CONFIRMED'))
);

CREATE TABLE notification_outbox (
    order_id uuid PRIMARY KEY REFERENCES orders (id),
    recipient_email text NOT NULL,
    status text NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'ACCEPTED', 'FAILED')),
    failures integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    next_attempt_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    claim_token uuid,
    lease_until timestamptz,
    accepted_at timestamptz
);

CREATE INDEX notification_outbox_pending_idx
    ON notification_outbox (next_attempt_at, order_id)
    WHERE status = 'PENDING';
```

The correct implementation writes only to PostgreSQL. The guarded update changes a pending order once and returns its stored address. A second confirmation of the same order changes no row and creates no new email job. The return value says whether the order changed, not whether a notification was sent.

```java
package com.example.notifications;

import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderConfirmation {

    private final JdbcTemplate jdbc;

    public OrderConfirmation(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public boolean confirm(UUID orderId) {
        var recipients = jdbc.query("""
                UPDATE orders
                SET status = 'CONFIRMED'
                WHERE id = ? AND status = 'PENDING'
                RETURNING recipient_email
                """, (result, rowNumber) -> result.getString(1), orderId);

        if (recipients.isEmpty()) {
            return false;
        }

        jdbc.update("""
                INSERT INTO notification_outbox (order_id, recipient_email)
                VALUES (?, ?)
                """, orderId, recipients.getFirst()); // Right: commit the job with the order.
        return true;
    }
}
```

A *claim* assigns a row to one worker. A *lease* makes the claim expire so another worker can pick it up if the first process dies. Each claim gets a fresh token. The token is also checked when a worker records an outcome: once another worker has replaced it, the original worker cannot overwrite the newer claim.

```mermaid
flowchart TD
    Pending["Pending row"] --> Leased["Leased row"]
    Leased -->|Send returns normally| Accepted["Accepted row"]
    Leased -->|Retry allowed| Retry["Retry time set"]
    Retry -->|Delay elapses| Pending
    Leased -->|Stop retrying| Failed["Failed row"]
    Leased -->|Lease expires| Pending
```
1. A **Pending row** becomes a **Leased row** when a worker claims it. The database status stays `PENDING`; the token and expiry record temporary ownership.
2. If submission returns normally and the claim still matches, the worker writes an **Accepted row** and clears the lease. Workers no longer select that row.
3. If the worker records a failure that the sample policy allows it to retry, it clears the lease and leaves the row pending with **Retry time set**. Once the delay elapses, it is an eligible **Pending row** again.
4. If the policy stops retrying, the worker writes a **Failed row**. This means that automatic attempts have stopped, not that no copy could have been accepted.
5. If the process vanishes or stalls until the lease expires, the **Leased row** becomes an eligible **Pending row** again. A new claim replaces the token.

The worker claims one job with one SQL statement. PostgreSQL’s `FOR UPDATE SKIP LOCKED` locks the candidate row and lets competing claim statements skip it rather than wait for that lock. The statement writes the lease before releasing the lock. The worker does not run inside an enclosing transaction: with the normal auto-commit setting, the claim, the network call, and the outcome update are three separate steps.

```java
package com.example.notifications;

import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mail.MailException;
import org.springframework.mail.MailPreparationException;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
public class NotificationWorker {

    private static final Logger logger = LoggerFactory.getLogger(NotificationWorker.class);

    private final JdbcTemplate jdbc;
    private final NotificationSender sender;

    public NotificationWorker(JdbcTemplate jdbc, NotificationSender sender) {
        this.jdbc = jdbc;
        this.sender = sender;
    }

    @Scheduled(fixedDelay = 1_000)
    public void deliverNext() {
        UUID token = UUID.randomUUID();
        var jobs = jdbc.query("""
                WITH candidate AS (
                    SELECT order_id
                    FROM notification_outbox
                    WHERE status = 'PENDING'
                      AND next_attempt_at <= CURRENT_TIMESTAMP
                      AND (lease_until IS NULL OR lease_until <= CURRENT_TIMESTAMP)
                    ORDER BY next_attempt_at, order_id
                    LIMIT 1
                    FOR UPDATE SKIP LOCKED
                )
                UPDATE notification_outbox AS job
                SET claim_token = ?, lease_until = CURRENT_TIMESTAMP + INTERVAL '60 seconds'
                FROM candidate
                WHERE job.order_id = candidate.order_id
                RETURNING job.order_id, job.recipient_email, job.failures
                """, (result, rowNumber) -> new ClaimedNotice(
                        new OrderConfirmationNotice(
                                result.getObject("order_id", UUID.class),
                                result.getString("recipient_email")),
                        result.getInt("failures")), token);

        if (jobs.isEmpty()) {
            return;
        }

        var job = jobs.getFirst();
        try {
            sender.send(job.notice());
        } catch (MailException failure) {
            recordFailure(job, token, failure);
            return;
        }

        // Require the current claim token; an older worker must not overwrite a newer claim.
        int updated = jdbc.update("""
                UPDATE notification_outbox
                SET status = 'ACCEPTED', accepted_at = CURRENT_TIMESTAMP,
                    claim_token = NULL, lease_until = NULL
                WHERE order_id = ? AND claim_token = ?
                """, job.notice().orderId(), token);

        if (updated == 0) {
            logger.warn("Claim replaced after email submission for order {}", job.notice().orderId());
        }
    }

    private void recordFailure(ClaimedNotice job, UUID token, MailException failure) {
        int failures = job.failures() + 1;
        boolean stop = failure instanceof MailPreparationException || failures >= 5;
        String status = stop ? "FAILED" : "PENDING";

        int baseDelay = 10 << job.failures();
        int delaySeconds = ThreadLocalRandom.current().nextInt(baseDelay, baseDelay * 2);

        int updated = jdbc.update("""
                UPDATE notification_outbox
                SET status = ?, failures = failures + 1,
                    next_attempt_at = CURRENT_TIMESTAMP + (? * INTERVAL '1 second'),
                    claim_token = NULL, lease_until = NULL
                WHERE order_id = ? AND claim_token = ?
                """, status, delaySeconds, job.notice().orderId(), token);

        if (updated == 0) {
            logger.warn("Claim replaced after email failure for order {}", job.notice().orderId());
        } else {
            logger.warn("Email status {} for order {} after failure {}: {}",
                    status, job.notice().orderId(), failures, failure.getClass().getSimpleName());
        }
    }

    private record ClaimedNotice(OrderConfirmationNotice notice, int failures) {
    }
}
```

The sample stops on a preparation failure or after five recorded failures. For other failures it increases the retry delay and adds *jitter*, a random variation that spreads out attempts. The first retry waits 10 to 19 seconds. This is a teaching policy, not a classification of every relay response. In production, stop retrying a definitively rejected recipient, alert on authentication failures, and slow submission when the relay signals temporary throttling. Retrying every row against invalid credentials wastes capacity without increasing the chance of success.

The 60-second lease is not a send deadline. If the relay accepts a message and the process dies before writing `ACCEPTED`, the next worker can submit it again. The token protects the database state, not the external side effect. A slow worker can also continue sending after another worker takes over its expired lease. Size the lease for realistic submission times and pauses, then monitor lease expiry rather than assuming the timeout settings rule it out.

Under load, this worker handles one attempt at a time per application instance and waits one second after each invocation finishes. If work arrives faster than that schedule can drain it, pending age rises even when the relay is healthy. Increase concurrency only within the relay’s limits, and isolate mail work from other scheduled tasks if they have different latency needs. Monitor pending age, terminal failures, and acceptance rate; agree on who investigates failed rows and when addressed rows are purged.

**Key points**
- Keep SMTP outside the database transaction that confirms the order.
- Claim work atomically, send without holding a row lock, and check the token when writing the outcome.
- Delayed retries reduce pressure on the relay; leases recover abandoned work but cannot prevent duplicate mail.

## What Email and Notifications Are NOT

The order database, the relay, and the recipient’s mailbox each know different things. Name your states and alerts after the component that can actually supply the evidence.

```mermaid
flowchart LR
    Db["Order committed"] --> Relay["Relay accepted"]
    Relay --> Mailbox["Mailbox outcome"]
```
1. **Order committed** means PostgreSQL has committed the order change and its outbox row. That gives the worker something to submit; it does not guarantee **Relay accepted**.
2. **Relay accepted** means the SMTP relay has accepted responsibility for the message. The **Mailbox outcome** is later and separate: the destination can accept the mail, reject it, or route it somewhere other than the inbox.
3. **Mailbox outcome** is not stored by this worker. The last state the application can record from this SMTP exchange is `ACCEPTED`.

### Not Part of the Database Commit

Moving the send to a callback that runs after commit prevents an email for a rolled-back order. It does not, by itself, preserve the work. The process can exit after PostgreSQL commits but before the callback runs. Handing the callback to an in-memory executor changes which thread does the work, not what survives a restart.

For a nonessential notification that you can regenerate or afford to lose, best-effort delivery may be enough. An internal “Send test email” command can also call the adapter directly when the operator deliberately wants to wait for the result. Neither case needs an outbox merely because it sends mail.

### Not Proof of Inbox Delivery

Do not expose `ACCEPTED` as “delivered.” A later bounce, a delivery failure reported after submission, may be available from your provider. If your product needs that distinction, store provider delivery events separately from local submission attempts. A delivery event still does not prove that a person read the message.

Do not assume a stable `Message-ID` header prevents duplicate mail. It is a message identifier, not a promise that an SMTP relay will treat the next submission as the same operation. PostgreSQL prevents a second confirmation job for this order; it cannot make the relay accept the job exactly once.

### Not a Channel Policy

An adapter can turn a notice into an email. It cannot decide whether the recipient should get an email, a message inside the application, or both. Put those rules where the product intent is known, not in a catch block around SMTP. Falling back to a text message after a mail timeout, for example, can contact the buyer twice when the relay accepted the email but the reply was lost.

**Key points**
- An after-commit callback is not a durable queue.
- Relay acceptance, mailbox delivery, and a person reading the message are distinct outcomes.
- Select channels explicitly rather than treating fallback as a transport detail.

## Putting It All Together

Place the application class in the same package as the example components. `@EnableScheduling` tells Spring to register the worker’s `@Scheduled` method. Apply the schema before startup, supply the environment variables from `application.yml`, and point SMTP at a capture relay you control for development. A capture relay records test messages without forwarding them to real recipients.

```java
package com.example.notifications;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableScheduling;

@SpringBootApplication
@EnableScheduling
public class NotificationApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(NotificationApplication.class, arguments);
    }
}
```

```mermaid
flowchart LR
    Fixture["Pending test order"] --> Command["Confirm once"]
    Command --> Pending["Pending email row"]
    Pending -->|Worker claims and submits the message| Capture["Capture relay accepts"]
    Capture -->|Send returns and matching-token update commits| Accepted["Accepted email row"]
```
1. Insert a **Pending test order** with a test address. Use an isolated database and a relay that cannot forward the message.
2. For **Confirm once**, call the injected `OrderConfirmation` bean from the existing order command or an integration test. Use the bean rather than constructing it yourself so Spring manages the transaction.
3. Once the command commits, the **Pending email row** exists alongside the confirmed order. A second call for the same order returns `false` and does not insert another row.
4. After the worker claims the row and submits the message, the **Capture relay accepts** it by positively acknowledging the completed message data. Inspect the actual recipient, subject, and body at the capture relay.
5. Verify the **Accepted email row** separately. It exists only if the send returns normally and the worker commits the outcome update with the matching claim token.

Use this fixture and inspection query with the same order ID you pass to `confirm`:

```sql
INSERT INTO orders (id, recipient_email, status)
VALUES ('9e4d0000-0000-4000-8000-000000000001', 'buyer@example.test', 'PENDING');

SELECT orders.status AS order_status,
       notification_outbox.status AS email_status,
       notification_outbox.failures,
       notification_outbox.accepted_at
FROM orders
LEFT JOIN notification_outbox ON notification_outbox.order_id = orders.id
WHERE orders.id = '9e4d0000-0000-4000-8000-000000000001';
```

Exercise the failure paths as well as the successful one. With the relay unavailable, confirm a fresh test order and check that the order still commits while the email row remains pending and its retry time advances. Bring the relay back before the retry budget runs out, then verify that it accepts a retried submission and the worker records `ACCEPTED`. In a separate test, stop the worker after relay acceptance but before the database update. After the lease expires, a new worker should be able to reclaim the row. If the capture relay shows two messages, you have reproduced the duplicate window the design must tolerate.

A useful first operational check is the age of the oldest pending row, not just the number of errors. A worker that has stopped polling can produce no SMTP failures while the backlog gets older.

```sql
SELECT count(*) AS pending_jobs,
       CURRENT_TIMESTAMP - min(created_at) AS oldest_pending_age
FROM notification_outbox
WHERE status = 'PENDING';
```

The age is `NULL` when there are no pending rows. Otherwise it includes delayed and leased jobs. Compare it with the product’s notification target and inspect those categories when it climbs. The application’s promise is that a committed order has a recoverable notification request, not that a slow or unavailable relay stops being slow or unavailable.

**Key points**
- Verify the order commit, the outbox state, and relay acceptance independently.
- Test relay outages and the crash window after acceptance, not just successful submission.
- Alert on pending age and recorded failures. Also monitor the time since the last successful poll to detect a stopped worker even when the queue is empty.
