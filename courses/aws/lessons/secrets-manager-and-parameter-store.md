# Secrets Manager and Parameter Store

On Monday, the `invoice-api` team rotates the password for its payment provider. The new password goes into AWS Secrets Manager, but the Java service read the old password only at startup. The deployment still looks healthy. Payment requests fail as soon as the provider stops accepting the old password.

The team adds a fresh lookup before every payment. That picks up changes, but it also makes every payment wait for an extra network call. A burst of checkout traffic now produces a burst of secret reads, even though almost every read returns the same value.

The team also needs to change the payment timeout from `1500` to `1800` milliseconds. The timeout is not confidential and has a different owner. Keeping it beside the password would let an operator who only needs to tune a timeout read the password too.

The next design gives each value its own home. The service reads the password from Secrets Manager and the timeout from AWS Systems Manager Parameter Store. Each Java process keeps a local copy, checks for changes on a schedule, and stops using an old copy after an explicit deadline.

**Secrets Manager and Parameter Store are regional AWS services for retrieving runtime values separately from application deployments: Secrets Manager manages credential versions and rotation, while Parameter Store manages named configuration values, including encrypted ones.**

## Give Each Value a Home

Start with the change you need to make, not with whether the value fits in a string. A payment credential has two systems that must agree: the payment provider that verifies it, and the AWS service that hands it to your application. A timeout has only one consumer that needs to agree with the value: the application applying it. That difference determines how to publish and roll back each change.

Secrets Manager identifies a secret by name or Amazon Resource Name (ARN), an AWS resource identifier. Every stored revision is a *version*. A *staging label* is a movable name for a version. An application usually reads `AWSCURRENT`, the label for the published version. Rotation is the coordinated change of a credential in the target system and in Secrets Manager. Moving the label alone does not change a password at the provider.

Parameter Store addresses values by name. A name such as `/prod/invoice/payment/timeout-ms` makes the environment, service, and purpose visible in an access policy. Updating a parameter creates a numbered version. A normal read by name returns the current version. Use `String` for this timeout. `SecureString` adds encryption through AWS Key Management Service (KMS), which controls use of encryption keys. It does not give the parameter a Secrets Manager rotation workflow.

```mermaid
flowchart TD
    A["Value used by invoice-api"] --> B["Payment credential"]
    A --> C["Payment timeout"]
    B --> D["Secrets Manager"]
    C --> E["Parameter Store"]
    D --> F["AWSCURRENT version"]
    E --> G["Current numeric version"]
```
1. **Value used by invoice-api** splits into **Payment credential** and **Payment timeout** because they have different owners and change procedures.
2. **Payment credential** goes to **Secrets Manager** so its publication can be coordinated with changes at the provider.
3. **Payment timeout** goes to **Parameter Store** so an operator can change it without gaining access to the credential.
4. **Secrets Manager** resolves the **AWSCURRENT version**, the secret version carrying the published label.
5. **Parameter Store** returns the **Current numeric version** when the application reads the parameter by name.

Create the timeout in the Region where the example runs. This command is for first creation; a deliberate update to an existing parameter needs `--overwrite`. Neither command needs access to the payment credential.

```bash
aws ssm put-parameter \
  --region eu-west-1 \
  --name /prod/invoice/payment/timeout-ms \
  --type String \
  --value 1500
```

Provision the secret separately under `prod/invoice/payment/credential`. The examples expect a `SecretString` containing one opaque credential, not a JSON object and not binary data. Use your approved provisioning workflow to set its value. Do not pass a real credential as a shell command argument that can end up in history or process inspection.

Not every setting belongs in a remote store. A value that only changes when you release code can stay with that release. A value that should change live across a fleet may need validators, staged deployment, and automatic rollback. Parameter Store gives you named values and versions, not that entire rollout process. Avoid paying for a runtime dependency you do not need.

**Key points**
- Choose the store by ownership and change procedure, not by data type.
- A staging label selects a stored version; it does not update the payment provider.
- Use a `String` parameter for a nonconfidential timeout.

## Build the Java Read Path

An AWS SDK client knows how to authenticate and make service calls. It is not a cache of the values those calls return. Build one client per service for the application, reuse it, and put the policy for refresh and expiry in your own code. This makes it possible to review exactly what happens when AWS is unreachable.

Import the approved AWS SDK for Java v2 BOM in your Maven build and add `software.amazon.awssdk:secretsmanager` and `software.amazon.awssdk:ssm`. The Spring example also uses `spring-boot-starter` and, for the outbound payment client, `spring-boot-starter-restclient`. The application needs an ordinary `@SpringBootApplication` in `com.example.invoice` so that Spring scans the types below. These properties contain identifiers, not values:

```yaml
invoice:
  aws:
    region: eu-west-1
    credential-secret: prod/invoice/payment/credential
    timeout-parameter: /prod/invoice/payment/timeout-ms
  payment:
    base-url: https://payments.example.com
```

A *call timeout* bounds an SDK operation across its attempts, while an *attempt timeout* bounds an individual attempt. Give both a budget. The numbers here are examples for a small remote read, not measurements or universal defaults.

```java
package com.example.invoice;

import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;

import software.amazon.awssdk.core.client.config.ClientOverrideConfiguration;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.secretsmanager.SecretsManagerClient;
import software.amazon.awssdk.services.ssm.SsmClient;

@Configuration(proxyBeanMethods = false)
@EnableScheduling
class PaymentAwsConfiguration {
    @Bean(destroyMethod = "close")
    SecretsManagerClient secretsManager(
            @Value("${invoice.aws.region}") String region) {
        return SecretsManagerClient.builder()
                .region(Region.of(region))
                .overrideConfiguration(readBudget())
                .build();
    }

    @Bean(destroyMethod = "close")
    SsmClient parameterStore(@Value("${invoice.aws.region}") String region) {
        return SsmClient.builder()
                .region(Region.of(region))
                .overrideConfiguration(readBudget())
                .build();
    }

    private static ClientOverrideConfiguration readBudget() {
        return ClientOverrideConfiguration.builder()
                .apiCallAttemptTimeout(Duration.ofMillis(800))
                .apiCallTimeout(Duration.ofSeconds(2))
                .build();
    }
}
```

Here is the tempting mistake. Constructor injection makes the service easy to test, but it does not change what the method does. Calling `authorizationValue()` still makes a remote request on every invocation.

```java
package com.example.invoice;

import software.amazon.awssdk.services.secretsmanager.SecretsManagerClient;

final class CredentialPerPayment {
    private final SecretsManagerClient secretsManager;
    private final String secretId;

    CredentialPerPayment(SecretsManagerClient secretsManager, String secretId) {
        this.secretsManager = secretsManager;
        this.secretId = secretId;
    }

    String authorizationValue() {
        // Wrong: every payment waits for an AWS read.
        return secretsManager.getSecretValue(request -> request
                .secretId(secretId)
                .versionStage("AWSCURRENT"))
                .secretString();
    }
}
```

Instead, keep an immutable *snapshot*: a value paired with the time it was read. Keep separate snapshots because a typo in the timeout must not prevent the service from accepting a valid rotated credential. The timeout here is a read timeout for the provider response, not a total payment deadline. The application accepts `100` to `5000` milliseconds. A failed refresh keeps the last valid value, but only for two minutes after its last successful read. That period is an explicit reliability and security decision, not an AWS retention setting.

```mermaid
flowchart TD
    A["Startup"] --> B["Initial remote reads"]
    C["Scheduled refresh"] --> D["Read and validate each value"]
    B --> E["Local snapshots"]
    D -->|"Success"| E
    D -->|"Failure"| F["Keep prior snapshot"]
    G["Payment request"] --> H["Check snapshot ages"]
    E --> H
    H -->|"Both usable"| I["Call payment provider"]
    H -->|"Missing or expired"| J["Fail without calling provider"]
```
1. **Startup** performs **Initial remote reads**. Both must succeed for the service to start; the results populate **Local snapshots**.
2. **Scheduled refresh** runs **Read and validate each value** independently. **Success** replaces the corresponding entry in **Local snapshots**. **Failure** takes the **Keep prior snapshot** path and does not renew that entry’s age.
3. A **Payment request** goes to **Check snapshot ages**, which examines the two entries in **Local snapshots** without calling AWS.
4. **Both usable** leads to **Call payment provider**. **Missing or expired** leads to **Fail without calling provider** because the service has no acceptable inputs.

```java
package com.example.invoice;

import java.time.Duration;

import jakarta.annotation.PostConstruct;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import software.amazon.awssdk.services.secretsmanager.SecretsManagerClient;
import software.amazon.awssdk.services.ssm.SsmClient;

@Component
final class PaymentSettings {
    private static final Logger LOGGER =
            LoggerFactory.getLogger(PaymentSettings.class);
    private static final long MAX_AGE = Duration.ofMinutes(2).toNanos();

    private final SecretsManagerClient secretsManager;
    private final SsmClient parameterStore;
    private final String secretId;
    private final String parameterName;

    private volatile Snapshot<String> credential;
    private volatile Snapshot<Duration> readTimeout;

    PaymentSettings(
            SecretsManagerClient secretsManager,
            SsmClient parameterStore,
            @Value("${invoice.aws.credential-secret}") String secretId,
            @Value("${invoice.aws.timeout-parameter}") String parameterName) {
        this.secretsManager = secretsManager;
        this.parameterStore = parameterStore;
        this.secretId = secretId;
        this.parameterName = parameterName;
    }

    @PostConstruct
    void load() {
        credential = readCredential();
        readTimeout = readTimeout();
    }

    @Scheduled(initialDelay = 30_000, fixedDelay = 30_000)
    void refresh() {
        try {
            credential = readCredential();
        } catch (RuntimeException failure) {
            LOGGER.warn("Payment credential refresh failed: {}",
                    failure.getClass().getSimpleName());
        }
        try {
            readTimeout = readTimeout();
        } catch (RuntimeException failure) {
            LOGGER.warn("Payment timeout refresh failed: {}",
                    failure.getClass().getSimpleName());
        }
    }

    String credential() {
        return requireFresh(credential);
    }

    Duration readTimeoutForPayment() {
        return requireFresh(readTimeout);
    }

    private Snapshot<String> readCredential() {
        String value;
        try {
            value = secretsManager.getSecretValue(request -> request
                    .secretId(secretId)
                    .versionStage("AWSCURRENT"))
                    .secretString();
        } catch (RuntimeException failure) {
            throw readFailure("Payment credential", failure);
        }
        if (value == null || value.isBlank()) {
            throw new IllegalStateException("Missing payment credential");
        }
        return new Snapshot<>(value, System.nanoTime());
    }

    private Snapshot<Duration> readTimeout() {
        String text;
        try {
            text = parameterStore.getParameter(request -> request
                    .name(parameterName))
                    .parameter()
                    .value();
        } catch (RuntimeException failure) {
            throw readFailure("Payment timeout", failure);
        }

        int milliseconds;
        try {
            milliseconds = Integer.parseInt(text);
        } catch (NumberFormatException failure) {
            throw new IllegalStateException("Payment timeout must be an integer");
        }
        if (milliseconds < 100 || milliseconds > 5000) {
            throw new IllegalStateException("Payment timeout is out of range");
        }
        return new Snapshot<>(Duration.ofMillis(milliseconds), System.nanoTime());
    }

    private static IllegalStateException readFailure(
            String setting, RuntimeException failure) {
        return new IllegalStateException(
                setting + " read failed: " + failure.getClass().getSimpleName());
    }

    private static <T> T requireFresh(Snapshot<T> snapshot) {
        // Right: a failed refresh never extends this deadline.
        if (snapshot == null || System.nanoTime() - snapshot.loadedAt() >= MAX_AGE) {
            throw new IllegalStateException("A required payment setting is unavailable");
        }
        return snapshot.value();
    }

    private record Snapshot<T>(T value, long loadedAt) {
        @Override
        public String toString() {
            return "Snapshot[redacted]";
        }
    }
}
```

**Key points**
- Reuse SDK clients and keep remote reads off the payment request path.
- Refresh independently owned values independently.
- Start the age clock on successful validation, not on each refresh attempt.

## Under the Hood

Follow `credential = readCredential()` from Spring initialization to a payment thread. The same SDK and publication mechanics apply to the timeout; its service operation is `GetParameter` instead of `GetSecretValue`.

```mermaid
sequenceDiagram
    participant Init as Initializer
    participant Store as PaymentSettings
    participant SDK as SDK client
    participant AWS as Secrets Manager
    participant Pay as Payment thread
    Init->>Store: load
    Store->>SDK: getSecretValue
    SDK->>AWS: Signed HTTPS request
    AWS-->>SDK: Published secret version
    SDK-->>Store: GetSecretValueResponse
    Store->>Store: Publish volatile snapshot
    Store-->>Init: load returns
    Pay->>Store: credential
    Store-->>Pay: Fresh credential
```
1. **Initializer** calls `load` on **PaymentSettings** after Spring injects its dependencies. This is where the first credential read happens.
2. **PaymentSettings** calls `getSecretValue` on **SDK client** with the secret identifier and the requested stage.
3. **SDK client** sends a **Signed HTTPS request** to **Secrets Manager** so AWS can identify and authorize the caller.
4. **Secrets Manager** returns the **Published secret version** after resolving `AWSCURRENT` and making its value available to the authorized caller.
5. **SDK client** decodes the reply into `GetSecretValueResponse` and returns it to **PaymentSettings**.
6. **PaymentSettings** validates the string and publishes a volatile snapshot so other threads can see the value and age together.
7. **PaymentSettings** returns control to **Initializer** once `load` finishes, including the timeout read that this credential-focused diagram omits.
8. **Payment thread** later calls `credential` on **PaymentSettings**, which returns a **Fresh credential** after checking the age. No SDK call occurs on this path.

### Spring Builds the Objects

`PaymentAwsConfiguration` contributes two client beans. The SDK builders configure the Region and the timeout settings and create reusable synchronous client objects. They do not fetch the application's secret or parameter. The explicit Region sets where the clients send service requests. It does not select which AWS identity will make them.

Spring resolves the constructor arguments for `PaymentSettings`, then `CommonAnnotationBeanPostProcessor` invokes `@PostConstruct`. A remote read that throws from `load()` fails bean initialization. In a normal Boot servlet startup, that prevents the application from reaching the lifecycle phase that starts the embedded server’s connectors. It is a deliberate choice: a process with no credential and no validated timeout should not begin accepting payments.

### The SDK Makes an Authorized Read

`SecretsManagerClient.getSecretValue` builds a `GetSecretValueRequest`. Since the client has no explicit credentials provider, it uses `DefaultCredentialsProvider`. Its provider chain looks for credentials in sources such as Java system properties, environment variables, web identity, shared profiles, and runtime role providers. Use a workload role in production: the role grants permissions, and the runtime supplies temporary credentials for it. Avoid injecting static access keys that might take precedence over the intended role.

The SDK serializes the request and signs it with AWS Signature Version 4, which binds the request to the AWS identity and protects the integrity of the signed parts. It sends that request over HTTPS to the regional service endpoint. Signing is not encryption; Transport Layer Security (TLS) protects the request and response in transit. The SDK can make another attempt for retryable failures, subject to its configured budgets. This is why a remote read is more than a map lookup even when no value changes.

Secrets Manager authorizes `secretsmanager:GetSecretValue` and selects the version marked `AWSCURRENT`. Secrets Manager encrypts secrets at rest with KMS. If you use a customer-managed KMS key, the caller must also be allowed to use `kms:Decrypt` for the read, and the key policy must permit that use. The Java code neither downloads the key nor decrypts the secret itself. The successful service response contains the plaintext string, which the SDK exposes through `GetSecretValueResponse.secretString()`.

`SsmClient.getParameter` builds a `GetParameterRequest` and follows the same shape: resolve credentials, sign, send, authorize, decode. The timeout is a `String`, so the request does not ask for decryption. If you deliberately store a value as `SecureString`, request `.withDecryption(true)` for a plaintext read and check the applicable KMS permissions. Encryption at rest does not keep a value encrypted inside the Java process that uses it.

### The Scheduler Publishes New Snapshots

Spring registers `refresh()` as a scheduled method through `ScheduledAnnotationBeanPostProcessor`. The scheduler invokes it on a scheduler thread, not on the thread handling a payment. `fixedDelay` measures the next delay from the end of the previous run. Both reads are synchronous and run in order, so slow AWS calls stretch the time between runs. They can also delay other scheduled work if those jobs share the same scheduler thread.

Each snapshot record is immutable. A write to the `volatile` field publishes the new reference and its contents to readers under the Java Memory Model. A payment thread therefore reads the value and timestamp from one snapshot, not from two writes that can interleave. The two fields are intentionally independent: a payment may see a new credential and an old-but-valid timeout. If you need multiple values to change as a unit, publish them as one validated snapshot instead of assuming that adjacent remote reads are atomic.

### See It Yourself

Set a breakpoint in `PaymentSettings.readCredential()`. It stops first during initialization and then on the scheduler thread. Set a second breakpoint in `PaymentSettings.credential()` and trigger a payment call. That breakpoint runs on the request path and does not call the SDK. Inspect the stack and thread names, not the secret value or the authorization header.

These commands show version metadata. The first displays staging labels by version ID without requesting the secret string. The second reads the nonsecret timeout parameter but only prints its version.

```bash
aws secretsmanager describe-secret \
  --region eu-west-1 \
  --secret-id prod/invoice/payment/credential \
  --query VersionIdsToStages

aws ssm get-parameter \
  --region eu-west-1 \
  --name /prod/invoice/payment/timeout-ms \
  --query Parameter.Version \
  --output text
```

**Key points**
- Spring initializes the snapshots before the application accepts servlet requests.
- The SDK signs a remote read; the AWS service authorizes it and returns the value.
- Scheduler threads refresh immutable snapshots; request threads only read them.

## Plan for Rotation, Outages, and Load

Ask the payment provider how it handles overlap: can both old and new credentials work for a while? With overlap, you can provision and test a replacement, publish it, and wait until consumers have moved before revoking the old credential. Some Secrets Manager rotation workflows use `AWSPENDING` during preparation and move `AWSCURRENT` after testing. That workflow needs integration with the target system. Secrets Manager does not know how to update an arbitrary payment provider.

```mermaid
flowchart TD
    A["Prepare replacement credential"] --> B["Test with payment provider"]
    B -->|"Fails"| C["Do not publish"]
    B -->|"Passes"| D["Move AWSCURRENT"]
    D --> E["Consumers refresh"]
    E --> F["Verify cutover"]
    F -->|"Old credential still in use"| G["Hold revocation"]
    F -->|"Cutover confirmed"| H["Revoke old credential"]
```
1. **Prepare replacement credential** creates a candidate and arranges for the provider to accept it. **Test with payment provider** checks the new credential before consumers can use it.
2. If the test **Fails**, **Do not publish** leaves the current version selected. If it **Passes**, **Move AWSCURRENT** makes the tested version available to normal readers.
3. **Consumers refresh** at their own pace after publication. **Verify cutover** checks adoption and provider authentication failures instead of assuming publication was instantaneous.
4. If **Old credential still in use**, **Hold revocation** preserves overlap while you investigate. If **Cutover confirmed**, **Revoke old credential** ends the overlap at the provider, not just in Secrets Manager.

A `30`-second delay is not a fleet-wide cutover guarantee. A process might finish a read of the old version just as you publish the new one, then fail its next few refreshes. In this example it may still use the old version until its two-minute age limit. An in-flight payment can also outlive the snapshot from which it got its credential. For planned rotation, allow time for both and verify adoption. If the provider only accepts one credential at a time, plan for a cutover window or a different credential strategy. For a suspected compromise, immediate revocation can be more important than uninterrupted payments.

Use the snapshot on the actual request. If you instead configure the authorization header once when constructing the HTTP client, refreshing `PaymentSettings` does not replace that header. This sample provider endpoint is a safe connectivity check, not a charge. It reads both settings immediately before use. The per-call client setup makes the binding visible for the lesson; a high-throughput service should reuse its HTTP transport and make any timeout reconfiguration explicit.

```java
package com.example.invoice;

import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
final class PaymentProviderProbe {
    private final PaymentSettings settings;
    private final String baseUrl;

    PaymentProviderProbe(
            PaymentSettings settings,
            @Value("${invoice.payment.base-url}") String baseUrl) {
        this.settings = settings;
        this.baseUrl = baseUrl;
    }

    void checkCredential() {
        SimpleClientHttpRequestFactory requestFactory =
                new SimpleClientHttpRequestFactory();
        requestFactory.setConnectTimeout(Duration.ofMillis(500));
        requestFactory.setReadTimeout(settings.readTimeoutForPayment());

        RestClient.builder()
                .baseUrl(baseUrl)
                .requestFactory(requestFactory)
                .build()
                .get()
                .uri("/v1/account")
                // Right: read the credential when constructing this request.
                .headers(headers -> headers.setBearerAuth(settings.credential()))
                .retrieve()
                .toBodilessEntity();
    }
}
```

For real payment operations, do not automatically repeat a charge because its response failed or because you suspect rotation. A lost response does not prove the charge failed. Use the provider’s idempotency mechanism, which lets repeated submissions of the same operation refer to one charge, and reconcile unknown outcomes before repeating them.

Estimate remote read volume before choosing a refresh interval. At `300` replicas and one read per value every `30` seconds, the steady-state estimate is about `10` reads per second per service, before retries. It says nothing about bursts. If replicas start together, each service can see up to `300` initial reads in a short window, followed by aligned refreshes. Bound deployment concurrency, spread refresh start times, and check service quotas and pricing for your workload. A quota rejection can cause retries, which consume some of the same capacity you were trying to free.

Decide what unavailable means. Before the deadline, a payment may proceed with the last valid value. After it, map the application's missing-settings failure to a temporary payment-unavailable response at the API boundary. Do not fall back to an empty credential or an unbounded cache. Keep liveness separate from that decision: restarting a process that is otherwise healthy discards the copy it could still have used and adds startup traffic. Where readiness governs only payment traffic, the snapshot age is useful input to that readiness check.

Track refresh failures, age since last success, AWS read latency, and provider authentication failures. Report failure categories such as authorization, throttling, timeouts, or invalid configuration. The teaching code logs a sanitized failure type and omits exception details; production instrumentation can extract approved metadata without recording response bodies, secret strings, or authorization headers. Never put credentials in metrics labels. A secret version ID can help a restricted diagnostic trace, but do not use version IDs as fleet-wide metric dimensions.

**Key points**
- Coordinate provider acceptance, label publication, consumer refresh, and revocation.
- Plan for burst traffic, not just average read rates.
- Keep bounded last-known-good values and alert before they expire.

## What Runtime Value Stores Are NOT

```mermaid
flowchart TD
    A["New requirement"] --> B["Deploy-time override"]
    A --> C["Immediate revocation"]
    A --> D["Application data"]
    B --> E["Use release configuration"]
    C --> F["Revoke at the provider"]
    D --> G["Use a data store"]
```
1. For a **New requirement** that is a **Deploy-time override**, **Use release configuration** so the setting changes with the release that depends on it.
2. For **Immediate revocation**, **Revoke at the provider** because publishing a version cannot retract credentials already read by consumers.
3. For **Application data**, **Use a data store** that supports the query, update, and consistency patterns the application needs.

### Not a Reason to Move Every Setting

If a setting must match the deployed code, bundling it with that release may be safer than changing it remotely. For example, changing an enum-like payment mode to a value that only the next binary understands creates a failure during a rolling deployment. Even with live refresh, version the contract for settings that different releases interpret differently.

### Not an Instant Revocation Mechanism

Removing access to `GetSecretValue` blocks future reads; it does not erase values read earlier. Moving `AWSCURRENT` also does not notify this application. A copied credential remains usable wherever the provider accepts it. For incident response, revoke it at the provider, then restore application access with a replacement.

### Not a Database or a Transaction

A customer’s payment state belongs in an application data store, not in one parameter per customer. These services do not give the example a transaction spanning the secret and the timeout. If two fields always need to change together, keep them in one versioned value when their ownership, access rules, and lifecycle match. Validate the whole value before publishing it locally.

**Key points**
- Keep settings with the release when their meaning depends on the binary.
- Revocation belongs at the system that verifies the credential.
- Separate remote reads do not provide atomic publication across values.

## Putting It All Together

Give `invoice-api` a workload role that can read exactly the secret and parameter it needs. Use the full ARN returned when you provision the secret, including its generated suffix. Parameter ARNs use `parameter/` followed by the path without its initial slash. The following identity policy is an example for a same-account deployment; replace the account number and example secret ARN with the real values. If the secret uses a customer-managed KMS key, add narrowly scoped decrypt access and check the key policy separately.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "secretsmanager:GetSecretValue",
      "Resource": "arn:aws:secretsmanager:eu-west-1:123456789012:secret:prod/invoice/payment/credential-a1B2c3"
    },
    {
      "Effect": "Allow",
      "Action": "ssm:GetParameter",
      "Resource": "arn:aws:ssm:eu-west-1:123456789012:parameter/prod/invoice/payment/timeout-ms"
    }
  ]
}
```

The runtime role does not need to write either value or to run `DescribeSecret` just because an operator uses it for diagnostics. Keep publishing and rotation permissions on separate identities. Private deployments also need network access to the regional service endpoints, and some credential sources need access to an endpoint to obtain temporary credentials. An allowed policy does not fix a missing network route, and a working network route does not grant permission.

```mermaid
flowchart TD
    A["Provision values and read policy"] --> B["Start invoice-api"]
    B --> C["Reach both regional services"]
    C --> D["Load and validate values"]
    D --> E["Serve from snapshots"]
    E --> F["Refresh and observe"]
    F -->|"Valid refresh"| E
    F -->|"No success before expiry"| G["Stop new payment calls"]
    G -->|"Fresh values restored"| E
```
1. **Provision values and read policy** creates the resources and gives the service identity permission to read them. **Start invoice-api** builds the clients using that identity.
2. **Reach both regional services** requires working network and authorization paths. **Load and validate values** checks both the credential shape and the timeout range before the service starts.
3. **Serve from snapshots** uses local data on the payment path. **Refresh and observe** reads AWS periodically and reports the outcome separately from customer traffic.
4. A **Valid refresh** keeps **Serve from snapshots** supplied with current inputs. **No success before expiry** takes the **Stop new payment calls** path rather than using a value indefinitely.
5. When **Fresh values restored** makes both snapshots usable again, **Serve from snapshots** resumes without a restart.

Before rollout, verify three cases in a nonproduction environment. Publish a new valid timeout and observe it take effect without restarting. Publish a malformed timeout and verify that it is rejected without echoing the input, while credential refresh continues. Finally, prevent remote reads long enough to cross the age limit: the AWS outage alone should not block provider calls while both snapshots pass their freshness checks. Requests that find either snapshot expired should fail without calling the provider, and new requests should be able to proceed once both snapshots are usable again.

Test rotation with the provider as a separate exercise. Verify that the first newly built request after a refresh uses the replacement credential, not one captured by an older client configuration. Then revoke the old credential and check that the fleet still authenticates. Those checks prove more than a successful AWS read: they prove that publishing a value changes what the application actually sends.

**Key points**
- Give the workload narrow read access; keep publishing permissions separate.
- Verify update, rejection, expiry, and recovery without relying on restarts.
- Test rotation at the provider, where credential acceptance actually changes.
