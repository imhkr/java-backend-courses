# Secrets Management

At 09:10, the billing service loses its connection to PostgreSQL. The database password was changed during a routine maintenance window, but the service still has the old password in `application.yml`. Existing connections keep working for a while. As the pool replaces them, new requests start failing.

The team removes the password from the repository and puts it in a deployment variable. That closes one leak, but it doesn't fix the rotation failure. Each running process still has its old value, and the deployment has no check that a replacement instance can open a new database connection before an old instance is stopped.

In the next rollout, each instance uses its workload identity, a cloud identity assigned to the running service, to read a credential from AWS Secrets Manager. The deployment proves that new instances can connect with the replacement credential before retiring instances that use the old one. Both credentials work during the handover.

The important change is not where the password is stored. It's that the team can now answer four questions: who can read it, when a process reads it, how a replacement takes effect, and when the old credential can safely stop working.

**Secrets management is the practice of controlling how sensitive credentials are issued, accessed, delivered, replaced, and revoked throughout an application's lifetime.**

## Start With the Credential Lifecycle

A secret is a value whose possession grants access or enables a sensitive operation. A database password is a secret. A database hostname, a username, and the Amazon Resource Name (ARN) that identifies a secret are usually configuration, not credentials. You can review those identifiers in a deployment manifest without including the value the application uses to authenticate.

Decide what must be true when the service starts. Billing cannot serve invoices without PostgreSQL, so the example in this lesson reads its database credential once per process and refuses to start if the read or database check fails. This is a *startup snapshot*: the running process keeps using what it read at startup. It does not make a secret-manager call on every request, and changing the stored value does not change a running process.

Decide who owns each operation. The billing workload can read its one secret. A separate operator or rotation workload creates replacement database credentials and publishes them. The application cannot publish a replacement in Secrets Manager or administer other database roles. Its PostgreSQL login can still perform its granted operations and, by default, change its own password. Compromising the workload's AWS read access exposes the credential but does not grant permission to publish a replacement for new instances to consume.

```mermaid
flowchart LR
    R["Rotation operator"] -->|issues login| D["PostgreSQL"]
    R -->|publishes credential| S["Secrets Manager"]
    I["Workload identity"] -->|identifies AWS caller| A["Billing instance"]
    A -->|sends signed GetSecretValue request| S
    S -->|returns credential if authorized| A
    A -->|opens connection| D
```
1. The **Rotation operator** issues a login in **PostgreSQL**, where the username, password, and privileges actually determine whether a connection is accepted.
2. The **Rotation operator** publishes that credential to **Secrets Manager** so consumers have a stable place to retrieve it. Publishing is separate from issuing the login.
3. The **Billing instance** uses AWS credentials for its **Workload identity** to sign the read request. Its read grant does not grant permission to publish a new value.
4. **Secrets Manager** checks authorization and, if allowed, returns the credential. The value is now in the application's memory; storage encryption does not protect that copy.
5. The **Billing instance** opens a connection to **PostgreSQL**, which checks the database credential independently of the cloud identity used to retrieve it.

Choose the identity mechanism before choosing the storage integration. Putting a long-lived AWS access key next to the database password just moves the starting point of the problem. On Amazon Elastic Kubernetes Service (EKS), for example, IAM Roles for Service Accounts (IRSA) lets a pod use a projected service account token to obtain temporary AWS credentials. Those AWS credentials authorize the secret read; they are not the credentials PostgreSQL accepts.

A secret store is worth the dependency when you need centralized access control, independent rotation, and a record of retrievals. A platform-mounted secret can also be a good delivery mechanism if the platform already handles retrieval and audit. But a file update still won't replace a password that a pool copied at startup. For local development, use a separate database and disposable credentials, not access to the production secret.

**Key points**
- Keep the secret identifier in deployment configuration and the secret value out of source control.
- Give the application read access; give credential issuance and publication to a separate identity.
- Choose explicitly whether credentials take effect at startup, on refresh, or per connection.

## Build a Startup Snapshot

Use `spring-boot-starter-data-jpa` for JPA and its connection-pool support, and add `org.postgresql:postgresql` at runtime. For the servlet application shown here, include `spring-boot-starter-webmvc` if it isn't already present; it supplies the embedded Tomcat stack and Boot's default Jackson 3 mapper. This example calls AWS directly: manage the AWS SDK for Java v2 modules with `software.amazon.awssdk:bom`, and add `software.amazon.awssdk:secretsmanager` and `software.amazon.awssdk:sts`. The STS module is needed for the web identity flow used by IRSA. Use the Boot dependency management for the Spring, HikariCP, and Jackson dependencies. The example parses the secret JSON with Jackson 3's `tools.jackson.databind.ObjectMapper`.

Keep the JDBC URL, expected AWS Region, and secret identifier outside the secret payload. That lets a reviewer check which database and AWS Region the service will contact without seeing the password. Store a JSON object with two string fields, `username` and `password`, in Secrets Manager. Publish them together: reading them in two independent calls leaves room to combine an old username with a new password.

```yaml
billing:
  database:
    jdbc-url: "jdbc:postgresql://billing-db.internal.example:5432/billing?sslmode=verify-full"
    secret-id: "${BILLING_DATABASE_SECRET_ARN}"
  aws:
    region: "${AWS_REGION}"
spring:
  jpa:
    hibernate:
      ddl-auto: validate
```

This `application.yml` has no fallback credential. Set `BILLING_DATABASE_SECRET_ARN` to the full ARN at deployment time. The PostgreSQL host must match its server certificate, and the client must trust the certificate authority. The schema is assumed to exist already: `validate` checks it instead of giving the billing runtime a reason to have schema-changing privileges.

The wrong design is easy to write. This example uses a fake development password, but the shape is the problem even with a strong value. Moving `password` to a private repository doesn't prevent it from being copied into an application artifact or from remaining in Git history.

```yaml
spring:
  datasource:
    url: "jdbc:postgresql://localhost:5432/billing"
    username: "billing_dev"
    password: "example-only-not-a-real-secret" # Wrong: a credential in application config.
```

Use a configuration properties type for the identifiers that Boot binds. It deliberately has no field named `password`.

```java
package com.example.billing;

import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties("billing")
public record BillingProperties(Database database, Aws aws) {

    public record Database(String jdbcUrl, String secretId) {
    }

    public record Aws(String region) {
    }
}
```

Put the read in a small class that receives its dependencies in the constructor. Ask explicitly for `AWSCURRENT`, the staging label that identifies the version callers should use now. The payload contract is narrow: this application accepts text JSON with two nonblank strings. Do not log the response or attach a parser exception to the startup error. Parser diagnostics can quote input, which is useful for ordinary configuration and dangerous for a password-bearing document.

```java
package com.example.billing;

import software.amazon.awssdk.services.secretsmanager.SecretsManagerClient;
import software.amazon.awssdk.services.secretsmanager.model.GetSecretValueRequest;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

final class DatabaseSecretReader {

    private final SecretsManagerClient client;
    private final ObjectMapper mapper;

    DatabaseSecretReader(SecretsManagerClient client, ObjectMapper mapper) {
        this.client = client;
        this.mapper = mapper;
    }

    Credentials readCurrent(String secretId) {
        var request = GetSecretValueRequest.builder()
                .secretId(secretId)
                .versionStage("AWSCURRENT")
                .build();
        var response = client.getSecretValue(request);
        String payload = response.secretString();
        if (payload == null || payload.isBlank()) {
            throw invalidPayload();
        }

        JsonNode document;
        try {
            document = mapper.readTree(payload);
        } catch (RuntimeException invalidJson) {
            // Do not retain parser diagnostics that can quote secret input.
            throw invalidPayload();
        }
        if (document == null || !document.isObject()) {
            throw invalidPayload();
        }
        return new Credentials(requiredText(document, "username"),
                requiredText(document, "password"));
    }

    private static String requiredText(JsonNode document, String field) {
        JsonNode value = document.get(field);
        if (value == null || !value.isString()) {
            throw invalidPayload();
        }
        String text = value.asString();
        if (text.isBlank()) {
            throw invalidPayload();
        }
        return text;
    }

    private static IllegalStateException invalidPayload() {
        return new IllegalStateException("Invalid billing database secret payload");
    }

    record Credentials(String username, String password) {

        @Override
        public String toString() {
            return "Credentials[redacted]";
        }
    }
}
```

Redacting `toString()` prevents an accidental log of the record from printing its fields. It is not a guarantee against serialization, a debugger, a heap dump, or direct logging of the accessors. The value returned by `secretString()` and the JDBC password are Java strings; dropping a reference does not zero their contents. Treat memory dumps as sensitive artifacts and don't collect them by default from this workload.

Define the `DataSource`, the object that supplies JDBC connections, as a Spring bean. JPA can use this bean without binding the password into `spring.datasource.password`. The pool limits below are example settings, not defaults to copy across services. In particular, the AWS call budget and the pool's wait for a database connection are different controls.

```java
package com.example.billing;

import java.time.Duration;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.secretsmanager.SecretsManagerClient;
import tools.jackson.databind.ObjectMapper;

@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(BillingProperties.class)
public class BillingDatabaseConfiguration {

    @Bean(destroyMethod = "close")
    SecretsManagerClient secretsManagerClient(BillingProperties properties) {
        return SecretsManagerClient.builder()
                .region(Region.of(properties.aws().region()))
                .overrideConfiguration(settings -> settings
                        .apiCallAttemptTimeout(Duration.ofSeconds(2))
                        .apiCallTimeout(Duration.ofSeconds(5)))
                .build();
    }

    @Bean
    DatabaseSecretReader databaseSecretReader(SecretsManagerClient client,
                                              ObjectMapper mapper) {
        return new DatabaseSecretReader(client, mapper);
    }

    @Bean(destroyMethod = "close")
    HikariDataSource dataSource(BillingProperties properties,
                                DatabaseSecretReader reader) {
        var database = properties.database();
        var credentials = reader.readCurrent(database.secretId());

        var pool = new HikariConfig();
        pool.setPoolName("billing-db");
        pool.setJdbcUrl(database.jdbcUrl());
        pool.setUsername(credentials.username());
        pool.setPassword(credentials.password()); // Snapshot for this pool's lifetime.
        pool.setMaximumPoolSize(8);
        pool.setMinimumIdle(1);
        pool.setConnectionTimeout(3_000);
        pool.setInitializationFailTimeout(5_000);
        return new HikariDataSource(pool);
    }
}
```

```mermaid
flowchart LR
    C["application.yml"] --> B["BillingProperties"]
    B --> F["DataSource factory"]
    F --> R["DatabaseSecretReader"]
    R -->|credential pair| F
    F --> P["HikariDataSource"]
    P --> J["JPA"]
```
1. **application.yml** supplies the database target, AWS Region, and secret identifier. Boot binds those settings to **BillingProperties**.
2. The **DataSource factory** receives **BillingProperties** as a bean dependency so it knows the secret identifier and JDBC target.
3. The **DataSource factory** asks **DatabaseSecretReader** for the current version before constructing a connection pool.
4. **DatabaseSecretReader** returns the validated credential pair to the **DataSource factory**. It is not added to Spring's configuration property sources.
5. The **DataSource factory** gives the pair to **HikariDataSource** and starts it. A positive initialization failure timeout tells HikariCP to fail startup if it cannot obtain an initial connection within its initialization policy.
6. **JPA** receives **HikariDataSource**. It borrows JDBC connections from the pool; it doesn't call the reader or retrieve passwords from AWS.

HikariCP's connection timeout governs how long a caller waits for a connection from the pool. The initialization failure timeout controls the initial acquisition policy, not the deadline of the entire Boot startup. Set driver and network timeouts as well, and measure full cold starts before choosing deployment deadlines. Don't mix a short pool wait with an assumption that every network operation underneath it ends on the same clock.

**Key points**
- Retrieve the username and password together from one version of the secret.
- Keep the value out of Spring's property sources and keep payloads out of logs.
- Fail startup when a required credential or its database connection is unavailable.

## Under the Hood

The line to follow is `reader.readCurrent(database.secretId())`. Spring calls it indirectly while constructing the `DataSource` singleton, not while parsing `application.yml` and not when a request enters Spring Security. By this point, `ConfigurationClassPostProcessor` has processed the configuration class and registered bean definitions for its `@Bean` methods. A bean definition describes how to make a bean. It does not hold the database password.

During context refresh, `AbstractApplicationContext.finishBeanFactoryInitialization()` calls the bean factory's `preInstantiateSingletons()`. Here, the bean factory is `DefaultListableBeanFactory`. As Spring creates the data source or a bean that needs it, it resolves the factory method's arguments and makes the required dependencies available first. Those include the SDK client, the JSON mapper, the reader, and the bound configuration properties. The lookup is explicit application code inside a factory method, not a special interpretation of the secret ARN by Spring.

```mermaid
sequenceDiagram
    participant F as Bean factory
    participant B as DataSource factory
    participant R as DatabaseSecretReader
    participant A as AWS SDK
    participant S as Secrets Manager
    participant H as HikariCP and JDBC driver
    participant P as PostgreSQL
    F->>B: Invoke dataSource
    B->>R: Call readCurrent
    R->>A: Call getSecretValue for AWSCURRENT
    A->>S: Signed GetSecretValue
    S-->>A: Return selected secret
    A-->>R: Return SDK response
    R-->>B: Return validated credential pair
    B->>H: Construct pool with credential pair
    H->>P: Open initial JDBC connection
    P-->>H: Accept login
    H-->>B: Return initialized pool
    B-->>F: Return initialized pool
```
1. The **Bean factory** invokes the **DataSource factory** on the thread refreshing the application context, after resolving its arguments.
2. The **DataSource factory**, through `DatabaseSecretReader`, asks the **AWS SDK** to read `AWSCURRENT`. The call blocks the refresh thread while it waits for the result.
3. The **AWS SDK** obtains AWS credentials and sends a signed `GetSecretValue` request to **Secrets Manager**. The credentials identify the caller; the ARN identifies the resource being read.
4. **Secrets Manager** checks authorization and returns the selected secret to the **AWS SDK**. This is the retrieval operation, not a database authentication attempt.
5. The **AWS SDK** returns its response to **DatabaseSecretReader**. The reader parses and validates the payload, then returns only the credential pair to the **DataSource factory**.
6. The **DataSource factory**, through the HikariCP constructor and PostgreSQL JDBC driver, opens an initial JDBC connection to **PostgreSQL** using that pair.
7. **PostgreSQL** accepts the login and establishes a database session. If the initial acquisition fails and the pool cannot initialize, the factory method does not return a usable bean.
8. The **DataSource factory** returns the initialized pool to the **Bean factory**. Spring retains the pool as a singleton and can inject it wherever a `DataSource` is required.

The AWS call starts with an immutable `GetSecretValueRequest`. Because the code doesn't supply a credentials provider, the SDK uses `DefaultCredentialsProvider`. That chain checks several sources in order, including Java system properties and environment credentials before web identity. On an IRSA-configured pod with no earlier credentials, the web identity provider uses the projected token and calls AWS Security Token Service (STS) to obtain temporary credentials. The SDK signs the Secrets Manager request using AWS Signature Version 4 and sends it over HTTPS. Unexpected static credentials in the process can change which identity makes the call, so don't inject them into a pod that should use IRSA.

Secrets Manager evaluates access to the secret. If the secret uses a customer-managed AWS Key Management Service (KMS) key, the caller also needs the applicable decrypt authorization for that key. The service returns the decrypted secret over the encrypted transport. The SDK represents the result as a `GetSecretValueResponse`; `secretString()` returns the text value. The Jackson mapper converts that text into a tree of `JsonNode` objects. The reader then extracts the two strings and does not retain the tree as a field. Neither the mapper nor the SDK updates Spring's `Environment`.

The `HikariDataSource(HikariConfig)` constructor starts a pool immediately. `HikariPool` performs its initial connection check with the configured credentials. Later, borrowing a pooled connection normally means checking out an existing connection, not authenticating to PostgreSQL again. Pool maintenance and connection creation can run on pool-managed threads; those threads use the credentials in this pool, not a fresh `GetSecretValueRequest`. A later reader invocation can observe an `AWSCURRENT` change once it propagates. Background connection-creation tasks in this process do not invoke the reader and continue using the pool's configured credential.

For a Boot servlet application with embedded Tomcat, the server object is created earlier than this sequence, but its connectors are not yet accepting traffic. `WebServerStartStopLifecycle` starts the web server during `finishRefresh()`, after singleton initialization. With this eager configuration, a denied secret read or failed pool initialization aborts startup before the port opens. Successful startup still doesn't prove that every operation is authorized or that capacity is adequate. Readiness, the deployment's decision that an instance may receive traffic, deserves its own check.

### See It Yourself

In a non-production deployment, put a breakpoint on `client.getSecretValue(request)` and one on `new HikariDataSource(pool)`. Watch the thread and stack, not the payload, and disable automatic evaluation of secret-bearing objects in the debugger. The first breakpoint is on the startup path. Sending application traffic after startup won't hit it again.

Check retrieval metadata in AWS CloudTrail, the AWS API audit service. In the Region where you made the call, use the following command from an operator identity with access to event history. The query prints the time, event name, and caller username field, not the full event. For an assumed role, inspect the event's identity metadata in your audit tooling to verify the role and session; the username field alone is not proof of workload identity.

```bash
aws cloudtrail lookup-events \
  --region "$AWS_REGION" \
  --lookup-attributes AttributeKey=EventName,AttributeValue=GetSecretValue \
  --max-results 10 \
  --no-paginate \
  --query 'Events[].{Time:EventTime,Name:EventName,Caller:Username}'
```

On PostgreSQL, inspect `pg_stat_activity` using an authorized database operator session. Filter to client backends and group by login to see which roles still have open sessions. This includes idle sessions but does not identify which instance owns each session.

```sql
SELECT usename, count(*) AS open_sessions
FROM pg_stat_activity
WHERE datname = 'billing'
  AND backend_type = 'client backend'
  AND usename IN ('billing_app_a', 'billing_app_b')
GROUP BY usename
ORDER BY usename;
```

**Key points**
- The secret read is an explicit, blocking operation during singleton creation.
- AWS authorization and PostgreSQL authentication happen in different systems with different credentials.
- The pool does not re-read the secret when it opens replacement connections.

## Design the Handover Before You Rotate

Rotation means replacing a credential and eventually disabling the one it replaced. For this startup-snapshot design, use two database login roles, `billing_app_a` and `billing_app_b`, with the same narrowly scoped runtime privileges. A role is PostgreSQL's unit of identity and permissions. Grant runtime privileges to a shared role, then grant membership to the two login roles. That way, privilege changes don't have to be maintained in two independent grant lists.

Changing the password of the active login in place is the wrong fit for this rollout. Already-authenticated connections can stay open, so a quick smoke test might pass. The first failure can arrive later, when an idle connection closes or a load spike causes the pool to open more connections.

```sql
-- Wrong for a startup snapshot: new connections from old pools lose access.
ALTER ROLE billing_app_a PASSWORD 'example-replacement-not-for-production';
```

A real password should not be pasted into a recorded command or SQL history. The following provisioning fragment changes login eligibility, not the password. Run it as a database operator after the role named `billing_app_b` has been provisioned with a fresh credential through your approved rotation path. Assume `billing_runtime` already has the required privileges on the billing schema and tables.

```sql
BEGIN;
GRANT billing_runtime TO billing_app_b;
ALTER ROLE billing_app_b LOGIN; -- Enable new logins without disabling A.
COMMIT;
```

```mermaid
flowchart TD
    A["A serves traffic"] --> B["Prepare login B"]
    B --> C["Publish B as current"]
    C --> D["Start replacements and verify login B"]
    D -->|checks pass| E["Drain A instances"]
    D -->|checks fail| F["Restore pointer to A"]
    E --> G["Disable login A"]
    F --> H["Keep A capacity"]
```
1. **A serves traffic** while instances that use `billing_app_a` remain healthy and can still open connections.
2. In **Prepare login B**, the operator creates or updates the inactive login and checks its privileges with a fresh connection. This proves that the replacement works before publishing it.
3. In **Publish B as current**, the operator moves `AWSCURRENT` to the version containing B's username and password. A keeps working at PostgreSQL.
4. In **Start replacements and verify login B**, each replacement reads `AWSCURRENT` at startup. The label change may take time to propagate. Before reducing A capacity, confirm that each replacement opens a fresh connection as B and can perform a representative operation with runtime privileges.
5. If checks pass, **Drain A instances**: remove them from traffic, finish in-flight work, stop the processes, and confirm that their database sessions are gone.
6. If checks fail, **Restore pointer to A** while A is still valid. Verify that replacement startups are using A before relying on them. Restoring the label does not repair a running B instance.
7. After a successful drain, **Disable login A** to prevent new connections using the old credential. Do not use this as a substitute for draining existing sessions.
8. On the failure branch, **Keep A capacity** serves requests while the team fixes B. Remove any failed replacement instances rather than assuming the label move reconfigures them.

The retirement step is short; the evidence that makes it safe takes longer. Verify sessions after draining, check for other consumers of A, and then disable the login. If the reason for rotation is suspected compromise rather than routine maintenance, the operator may need to revoke sooner and explicitly terminate existing sessions. That can interrupt requests or roll back in-flight work. Make that a deliberate incident decision.

```sql
ALTER ROLE billing_app_a NOLOGIN; -- Blocks new logins, not existing sessions.
```

Plan capacity for the overlap. With six old instances and six new ones, each capped at eight connections, the two groups can use up to 96 connections together, before migrations, monitoring, or other services. Even if the steady-state service fits comfortably, a rollout can exceed the database connection budget. Limit concurrent replacements or reserve enough capacity for the overlap. Do the same for the secret store: a cluster restart creates many concurrent reads and may also create a burst of identity requests to STS.

If an AWS outage prevents credential retrieval, already-running instances can keep serving as long as PostgreSQL still accepts their saved credential. New instances cannot complete startup while the required retrieval fails. A deployment that removes every old instance before replacements are ready turns a dependency outage into a billing outage. Preserve healthy capacity, bound startup retries, and alert separately on secret retrieval failures, database login failures, and pool waits. Otherwise all three look like requests timing out.

**Key points**
- For restart-based rotation, keep old and new database logins valid during the rollout.
- Prove the replacement can open fresh connections before draining the old processes.
- Budget database connections and secret reads for rollout overlap, not just steady state.
- `NOLOGIN` blocks future sessions; it does not terminate existing ones.

## What Secrets Management Is NOT

```mermaid
flowchart LR
    R["Credential decision"] --> P["Runtime delivery"]
    R --> A["Scoped authorization"]
    R --> C["Controlled replacement"]
```
1. Start with a **Credential decision**: identify what a caller can do with the value and what happens if it's exposed or replaced.
2. **Runtime delivery** keeps credential values out of source and build artifacts while giving the process a way to receive them.
3. **Scoped authorization** limits the workload to the secret and operations it needs. Storing values centrally doesn't supply that limit on its own.
4. **Controlled replacement** determines how consumers adopt a new value and how the old value stops working. It requires a rollout or a refresh design, not just a store write.

### Not a Different Way to Commit a Password

Base64 is an encoding: anyone with the encoded text can decode it without a key. Putting base64 in a manifest is still putting the secret in the manifest. The same goes for credentials in build arguments or generated configuration bundled in a container image. Put a reference in the deployment instead. If a real value reaches Git, an image, or a log, rotate or revoke it first; removing the visible copy does not invalidate copies someone already obtained.

### Not Permission to Read Every Secret

IAM is AWS's authorization system. For the application's identity policy, name the exact secret ARN, including the suffix in its full ARN. The following policy uses a fictional account and ARN; replace the entire ARN with the value from your deployment. It grants no permission to list, write, or rotate secrets.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "secretsmanager:GetSecretValue",
      "Resource": "arn:aws:secretsmanager:ap-south-1:123456789012:secret:prod/billing/database-AbCdEf"
    }
  ]
}
```

The policy assumes any required KMS permissions are handled separately. If using a customer-managed key, scope decrypt permission to that key and restrict its use to the intended Secrets Manager path where your policy permits. Also distinguish a narrow read grant from a version restriction: the sample policy grants reads of the named secret. The application's request chooses `AWSCURRENT`; the policy shown does not force every caller to request that label.

### Not Automatic Refresh or Immediate Revocation

A store update changes what a subsequent read returns. It doesn't rewrite a string or replace a live connection pool. AWS may refresh the temporary credentials it uses for AWS API calls; that is independent of refreshing the PostgreSQL credential stored in Secrets Manager. Likewise, deleting a secret from the store does not disable the database login. To prevent new database sessions, change the credential or login policy at PostgreSQL. To end existing sessions, drain or terminate them separately.

If restarts cannot meet your rotation deadline, design live refresh explicitly: fetch and validate the new credential, prove a replacement pool can connect, switch new borrows to it, and drain the old pool before closing it. This adds concurrent state transitions and failure recovery. Don't put remote secret retrieval on the request path as a shortcut; a slow control-plane dependency would then consume capacity in the request path.

**Key points**
- Encoding and concealment don't make a committed credential safe.
- Scope the workload's read access to the named secret and required key permissions.
- Secret publication, consumer refresh, and database revocation are separate operations.

## Putting It All Together

For billing, choose a stable secret ARN, a narrowly scoped workload identity, and an eager startup read. Keep the credential pair in one payload. Let HikariCP hold it for that process's lifetime. Use the deployment to replace consumers rather than hiding a second refresh mechanism inside the data source. Revisit that decision only when the required rotation deadline or deployment constraints make a restart-based handover unsuitable.

```mermaid
flowchart LR
    I["Authorize workload"] --> S["Read at startup"]
    S --> V["Verify database access"]
    V --> T["Serve traffic"]
    T --> C["Start and verify replacements"]
    C -->|checks pass| O["Drain old instances"]
    O -->|old sessions closed| D["Retire old login"]
```
1. **Authorize workload** gives the billing identity permission to read the one secret, without granting permission to publish it.
2. **Read at startup** fetches `AWSCURRENT` once for that process and validates the payload before creating the pool.
3. **Verify database access** proves the pool can authenticate. A deployment check should also exercise a representative database operation under the runtime grants.
4. **Serve traffic** uses the initialized pool and doesn't depend on Secrets Manager for every request.
5. **Start and verify replacements** confirms that new instances connect as the intended login and can perform a representative operation while old instances can still serve and reconnect.
6. **Drain old instances** removes them from traffic, lets in-flight work finish, and stops the old processes. Confirm that their database sessions are closed.
7. **Retire old login** only after the drain is complete and no other consumer still needs that login.

Rehearse the failure branches before you need them. In a disposable environment, remove the workload's read permission and confirm that a replacement stops at retrieval while existing capacity stays up. Publish a credential for a login PostgreSQL won't accept and verify that startup fails at connection initialization instead. Finally, rotate successfully while keeping a session open under the old role; watch the session counts and confirm that closing the old pool, not changing the secret label, removes the old session.

Put the same distinctions in the on-call runbook. A denied `GetSecretValue` points first to workload identity, secret access, or key permissions. A successful read followed by a rejected login points to the published credential and PostgreSQL role state. A healthy new instance followed by slow requests during rollout can point to pool pressure or the database connection limit. Keep errors and metrics useful without logging credential material: report the failed phase, the operation, and the affected deployment, not the secret response.

The outcome to aim for is not just a clean repository. It is a service that can explain which credential a new process will use, prove that it works, and retire the previous one without guessing what the running fleet has cached.

**Key points**
- Test denied reads, invalid logins, and successful handovers as distinct cases.
- Preserve old capacity until replacement instances can establish fresh, useful database connections.
- Treat rotation as complete only after old consumers are drained and obsolete access is revoked.
