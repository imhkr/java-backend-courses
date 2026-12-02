# Secrets with Vault

At 02:40 on a Tuesday, the order platform needed one change: the password of the `orders` database user. That password lived in the config repository as `{cipher}9f8a1c2b...`, the form you get by adding `{cipher}` to the ciphertext returned by Spring Cloud Config's `/encrypt` endpoint, so the change meant encrypting the new value, editing `order-service.yml`, opening a pull request, and merging it. Four services picked the new value up at their next restart. Two kept their old pools. Existing connections continued to work, but attempts to open new connections with the old password failed for six hours before anyone connected the two events.

The security review that followed found a worse problem than the outage. The key that decrypts every `{cipher}` value in that repository lived in a CI variable and, for convenience, in `application.yml` of the config server itself. Anyone who could read the repository could read the ciphertext; anyone who could read the pipeline could read the key. Nothing recorded which workloads retrieved each password, and Git history retained old ciphertext that anyone with the corresponding key could decrypt.

What the team needed was scoped secret access, audit records of retrieval, and short-lived credentials where the issuer supported them. HashiCorp Vault can provide those controls.

Vault adds another stateful network dependency for services that require it at startup. Plan for sealing, unsealing, and connection failures, and avoid distributing a shared, broadly privileged token as a workaround.

**HashiCorp Vault encrypts stored secrets, authorizes secret access against policies that match the requested path, and can issue leased credentials that it attempts to revoke at expiry.**

## The Problem and the Shape of the Fix

### What the Config Server protects, and what it does not

Spring Cloud Config serves external configuration. Its Git backend can combine shared, application-specific, and profile-specific sources. To encrypt a value, POST it to `/encrypt` and prefix the returned ciphertext with `{cipher}` before storing it. With server-side decryption enabled, the server returns the decrypted value to an authorized client.

That design protects the repository, not the secret. With symmetric encryption, the key is configured through `encrypt.key`; Config Server also supports keystore-based encryption. Anyone with the ciphertext and corresponding decryption key can recover the plaintext. With server-side decryption enabled, any client authorized to fetch the configuration response receives its decrypted values. Enforce authorization on those responses rather than relying on repository permissions or network reachability.

Three properties are missing, and each one matters independently. First, scope: a YAML document has no notion of "payment-service may read this key but order-service may not". Second, lifetime: encrypting a password in Git does not control when its issuer expires, rotates, or revokes it. Third, evidence: Config Server serves configuration responses; even with request logging enabled, those logs do not show which individual keys the client used.

### Four nouns that explain Vault

Four concepts explain how this lesson uses Vault: path, engine, policy, and lease.

A **path** names a secret, like `secret/data/order-service`. Everything in Vault is addressed by path, and a path is also the unit of permission.

A **secrets engine** is the component mounted at a path prefix that knows how to produce or store secrets. The key-value engine stores what you put in. Reading a dynamic database credentials path creates a new database login; static roles instead manage credentials for existing logins. The Transit engine performs cryptographic operations without returning key material by default, but keys configured as exportable can be exported.

A **policy** is a document listing paths and the capabilities allowed on them (`read`, `list`, `create`, `update`, `delete`). Vault evaluates the token's effective policies for operations protected by its ACLs.

A **lease** is a lifetime attached to something Vault issued. Static values in the key-value engine have no lease. Dynamic database credentials have a lease. If it expires without renewal, Vault attempts to revoke the credential at the database.

```mermaid
flowchart TB
  A["Value the service needs"] --> B{"May every repo reader see it?"}
  B -->|"yes"| C["Config Server"]
  B -->|"no"| D["Vault"]
  D --> E["Policy controls access"]
  D --> F["Lease tracks dynamic credentials, not static KV values"]
  C --> G["Shared, service, and profile property sources"]
```

1. `A` is the starting question for any value your service reads at startup: a feature flag, a URL, a password, an API key.

2. `B` asks whether that value is safe for everyone with repository access to see in plaintext. Feature flags and timeouts are; passwords and API keys are not.

3. If the answer is yes, the `C` branch is correct: put it in the config repository, where it gets review, history and environment-specific overrides for free.

4. `G` represents the property sources served by Config Server. The client imports the applicable shared, service, and profile sources into its `Environment`.

5. If the answer is no, the `D` branch applies: the value goes to Vault, and the service reads it with a token.

6. `E` is the part a config repository cannot do. A policy decides that `payment-service` may read `secret/data/payment-service` and nothing else, and that decision is enforced by the server, not by convention.

7. `F` applies to dynamic credentials. At lease expiry, Vault attempts revocation. In the PostgreSQL example, `VALID UNTIL` separately blocks new password authentication after the configured cutoff; it does not end existing sessions.

There is a useful consequence of this split: most configuration is not secret, and moving it to Vault makes it worse. Flags, retry counts and log levels belong in Git where a reviewer can see the diff. Only the values in the `D` branch belong in Vault. This lesson builds on the config server and runtime refresh lessons that come before it.

### Creating the path, the policy and the token

A development Vault starts with an in-memory store and a root token. For the local Spring Boot run, set `SPRING_CLOUD_VAULT_URI` to `http://127.0.0.1:8200` and supply the generated AppRole IDs through `VAULT_ROLE_ID` and `VAULT_SECRET_ID`. Before running the database example, provision the `orders` database and a management account, and use a hostname that resolves from Vault. The dev root token and disabled TLS are for the local demo only.

```bash
export VAULT_ADDR=http://127.0.0.1:8200
vault server -dev -dev-root-token-id=root &
export VAULT_TOKEN=root
until vault status >/dev/null 2>&1; do sleep 1; done

vault kv put secret/order-service payment.api-key=demo-not-a-real-key

vault policy write order-service-policy order-service.hcl
vault auth enable approle
vault write auth/approle/role/order-service \
  token_policies=order-service-policy token_ttl=20m token_max_ttl=1h secret_id_ttl=10m

vault read -field=role_id auth/approle/role/order-service/role-id
vault write -field=secret_id -f auth/approle/role/order-service/secret-id
```

The `-dev` flag mounts the key-value engine version 2 at `secret/`. Version 2 is why the policy below says `secret/data/order-service` while the CLI says `secret/order-service`: the CLI hides the `/data/` segment, the API does not. The application reads the API path.

```hcl
path "secret/data/order-service" {
  capabilities = ["read"]
}

path "secret/metadata/order-service" {
  capabilities = ["read"]
}

path "database/creds/order-service" {
  capabilities = ["read"]
}
```

The policy grants read on the order-service paths. A token with this policy and nothing else can read the order-service values and request its database credentials. It cannot list `secret/`, read `secret/data/payment-service`, or write to the key-value engine. That is the property the config server lacks.

The role requests an initial token TTL of 20 minutes and caps renewal at one hour from issuance, assuming the Vault limits are not lower and the settings remain unchanged. Use the login and renewal responses to determine the effective TTL. The `role_id` is not secret; the `secret_id` is, and `secret_id_ttl=10m` means it expires ten minutes after issue, which is why real deployments deliver it at runtime through a trusted channel rather than baking it into an image. The numbers come from the commands as written here.

| Engine | What it holds | When to use it |
|---|---|---|
| Key-value v2 | Named values, with a version per write | API keys and passwords that already exist elsewhere |
| Database | Credentials generated per read, with a lease | PostgreSQL or MySQL logins for services |
| Transit | Encryption keys used through an API | Encrypting columns in your own database |

**Key points**
- A config repository protects the file, not the value; the decryption key is usually nearby.
- Vault's four nouns are path, engine, policy and lease.
- Naming the API path (`secret/data/...`) rather than the CLI path is a common first mistake.

## Wiring Vault Into a Spring Boot Service

### The dependency and the import

Spring Cloud Vault plugs into Spring Boot's config-data mechanism, the same mechanism that loads `application.yml`. You do not write a bootstrap class or touch the `Environment` yourself.

```xml
<dependencies>
  <dependency>
    <groupId>org.springframework.cloud</groupId>
    <artifactId>spring-cloud-starter-vault-config</artifactId>
  </dependency>
  <dependency>
    <groupId>org.springframework.cloud</groupId>
    <artifactId>spring-cloud-vault-config-databases</artifactId>
  </dependency>
  <dependency>
    <groupId>org.springframework.cloud</groupId>
    <artifactId>spring-cloud-starter-config</artifactId>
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
```

With the starter on the classpath, a `spring.config.import` entry beginning with `vault:` is resolved by the Vault config-data resolver, and the values it finds become ordinary properties. The database integration adds the database credentials to those properties, so application code does not need to call Spring Vault classes directly.

```yaml
spring:
  application:
    name: order-service
  config:
    import:
      - "optional:configserver:"
      - "vault://"
  cloud:
    vault:
      uri: https://vault.orders.svc:8200
      fail-fast: true
      authentication: APPROLE
      app-role:
        role-id: ${VAULT_ROLE_ID}
        secret-id: ${VAULT_SECRET_ID}
      kv:
        enabled: true
        backend: secret
        application-name: order-service
        default-context: order-service
      database:
        enabled: true
        role: order-service
app:
  db:
    url: jdbc:postgresql://postgres:5432/orders
payment:
  base-url: https://payments.internal
```

Two imports are declared: the config server carries the non-secret configuration, Vault carries the secrets. Keep the two sets disjoint, and the question of which source wins stops mattering. `spring.cloud.vault.kv.application-name` selects the application context. The bare import also considers `spring.cloud.vault.kv.default-context`, normally `application`; the example sets both to `order-service` to avoid a separate shared path. If profile contexts are selected, the client also requests paths such as `secret/data/order-service/prod`. Grant those paths explicitly or narrow the import; the base-path grant does not cover them.

Vault keys become property names unchanged. A key named `payment.api-key` is the property `payment.api-key`, which is why the key name contains the dot. You can also write nested maps into Vault and get nested properties, but flat dotted keys are the least surprising choice.

```java
package com.example.vault;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class PaymentClient {

    private final String apiKey;
    private final String baseUrl;

    public PaymentClient(@Value("${payment.api-key}") String apiKey,
                         @Value("${payment.base-url}") String baseUrl) {
        this.apiKey = apiKey;
        this.baseUrl = baseUrl;
    }

    public String baseUrl() {
        return baseUrl;
    }

    public String maskedKey() {
        return apiKey == null || apiKey.isBlank() ? "unset" : "[redacted]";
    }
}
```

The class looks like it reads a config file. Resolution happens once, when the bean is created, against the `Environment` that already contains the Vault property source. `maskedKey()` reports only whether a nonblank value was supplied. This example demonstrates injection; it does not make a payment request.

### Choosing how the service proves who it is

The token that reads a path has to come from somewhere, and that is the weakest link in most installations. The flowchart below is the decision you make once per deployment target.

```mermaid
flowchart TB
  Q{"Where does the process run?"}
  Q -->|"Kubernetes pod"| K["Kubernetes auth"]
  Q -->|"VM or non-Kubernetes container"| A["AppRole example"]
  Q -->|"Developer laptop"| T["TOKEN auth with spring.cloud.vault.token"]
```

1. `Q` asks where this deployment runs, including local development.

2. In the `K` branch, the pod presents a short-lived projected service-account JWT. Vault validates it using the Kubernetes API. The JWT is a sensitive bootstrap credential, but the pod does not need a separately provisioned long-lived Vault secret.

3. In the `A` branch, the service presents its RoleID and a provisioned SecretID and receives a Vault token with a TTL.

4. In the `T` branch, supply a scoped development token through `spring.cloud.vault.token`, for example with `SPRING_CLOUD_VAULT_TOKEN`. To use `VAULT_TOKEN` from the CLI environment, map it explicitly with `spring.cloud.vault.token: ${VAULT_TOKEN}`. Do not reuse a human identity as a production workload identity.

Token lifetime and renewability depend on token type and configuration. Batch tokens are not renewable, and some root tokens do not expire. An expiring token stops working when its TTL elapses unless it was successfully renewed.

### Reading credentials that expire

The key-value path gives you values that live until someone changes or deletes them. The database engine gives you an expiring username and password. Spring Cloud Vault reads `database/creds/order-service` and exposes the returned values as `spring.datasource.username` and `spring.datasource.password` by default. The example below uses those properties to build a Hikari connection pool: a set of open database connections the service can reuse.

```java
package com.example.vault;

import javax.sql.DataSource;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class DatabaseConfig {

    private final String jdbcUrl;
    private final String username;
    private final String password;

    public DatabaseConfig(@Value("${app.db.url}") String jdbcUrl,
                          @Value("${spring.datasource.username}") String username,
                          @Value("${spring.datasource.password}") String password) {
        this.jdbcUrl = jdbcUrl;
        this.username = username;
        this.password = password;
    }

    @Bean(destroyMethod = "close")
    public DataSource dataSource() {
        HikariConfig config = new HikariConfig();
        config.setJdbcUrl(jdbcUrl);
        config.setUsername(username);
        config.setPassword(password);
        config.setPoolName("orders-pool");
        config.setMaximumPoolSize(10);
        return new HikariDataSource(config);
    }
}
```

This pool uses one credential for its entire lifetime. Setting Hikari's `maxLifetime` to 55 minutes would retire individual connections; it would not fetch a new credential. After expiry, the same pool would try to open replacements with the old username and password. If the service must stay up past the lease, plan how to replace the pool without interrupting work in progress.

```bash
vault secrets enable database
vault write database/config/orders \
  plugin_name=postgresql-database-plugin \
  allowed_roles="order-service" \
  connection_url="postgresql://{{username}}:{{password}}@postgres:5432/orders?sslmode=disable" \
  username="vault_admin" password="change-me"

vault write database/roles/order-service \
  db_name=orders \
  creation_statements="CREATE ROLE \"{{name}}\" WITH LOGIN PASSWORD '{{password}}' VALID UNTIL '{{expiration}}'; GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO \"{{name}}\";" \
  default_ttl="1h" max_ttl="24h"

vault read database/creds/order-service
```

The creation statement gives the generated role the listed privileges and sets its initial password expiration with `VALID UNTIL`. PostgreSQL rejects new password authentication after the current cutoff even if Vault cannot revoke the role. Successful lease renewal can extend the cutoff, and existing sessions are not ended by it. The account used in `database/config` needs permission to manage those roles and grant the listed table privileges. It should not have unrelated privileges.

**Key points**
- `spring.config.import=vault://` turns Vault values into properties; no bootstrap code is needed.
- Name Vault keys exactly as the property names you want to inject.
- Prove identity with Kubernetes auth in pods and AppRole elsewhere; a baked token defeats the design.
- Database credentials arrive as properties, but a pool built from them does not rotate itself.

## Under the Hood

The interesting part is the ordering. The config-data phase runs before a single application bean exists, on the thread that called `SpringApplication.run`.

The starting point is `ConfigDataEnvironmentPostProcessor`, an environment post-processor that Boot applies before the application context is created. Boot discovers imports as it processes configuration documents and asks its registered resolvers whether they can handle each location. Spring Cloud Vault recognizes `vault:` locations. The resolver's config-data Binder can see inputs already available at that point, such as system properties, command-line values, environment variables, and available config documents. The connection settings cannot come only from the Vault import they are needed to open.

```mermaid
sequenceDiagram
  participant Boot
  participant Loader
  participant Client
  participant Vault
  participant Store
  Boot->>Loader: Load vault://
  Loader->>Client: Build client from properties
  Client->>Vault: POST /v1/auth/approle/login
  Vault-->>Client: Client token 20m
  Client->>Vault: GET /v1/secret/data/order-service
  Vault->>Store: Read secret/data/order-service
  Store-->>Vault: Return ciphertext
  Vault-->>Client: Return data.data map
  Client-->>Loader: Return secret values
  Loader-->>Boot: Return property sources
  Boot->>Boot: Add properties and bind beans
```

1. `Boot` starts the run and reaches the config-data phase, before any bean definition is used to create an instance and before the web server's connectors are opened.

2. After the resolver handles `vault://`, `Boot` calls `Loader`, the Vault config-data loader, to load the resolved location.

3. `Loader` sets up `Client` from `spring.cloud.vault.*` and uses it to load the context for the application name.

4. `Client` performs the login: `POST /v1/auth/approle/login` with the role ID and secret ID in the JSON body. Vault checks the role, checks the secret ID's TTL and its use limit, and issues a token.

5. `Vault` returns `auth.client_token`, `auth.lease_duration`, and `auth.renewable`. The duration is 1,200 seconds if no tighter limit applies. The client sends the token in the `X-Vault-Token` header on subsequent authenticated requests.

6. `Client` issues `GET /v1/secret/data/order-service`. The `/data/` segment is part of the API path for a key-value version 2 mount; the CLI hides it.

7. `Vault` resolves the service token and checks its effective policies against the read operation and API path. A matching policy must grant `read`; an explicit exact-path rule is sufficient but not required. Vault denies unauthorized requests before dispatching them to the secrets engine.

8. The KV v2 engine resolves the requested version and reads its metadata and value through Vault's storage barrier. The storage backend uses internal keys, not the `/v1/secret/data/...` URL.

9. The storage backend returns encrypted records. Vault's storage barrier decrypts them in memory on the unsealed server.

10. `Vault` returns JSON shaped like `{"data":{"data":{...},"metadata":{"version":3,...}}}`. The inner map at `data.data` holds your keys. For this KV v2 read, `lease_id` is empty and `renewable` is false. The value is not leased; KV v2 can still be configured to soft-delete versions after a set interval.

11. `Client` returns the values, and `Loader` returns the property sources. The database integration also reads `database/creds/order-service` and maps the returned `username` and `password` to the datasource property names. Boot adds the sources to the `Environment` alongside the file-based sources.

12. `Boot` continues: beans are instantiated, and each `@Value` or `@ConfigurationProperties` binding reads from the `Environment` that now contains the Vault values. Only at the end of startup, when `WebServerStartStopLifecycle` starts during `finishRefresh()`, does the server's connector open its port.

The second, quieter thread is the token. It lives longer than a single startup and has to be kept alive while the application runs.

```mermaid
stateDiagram-v2
  [*] --> Login
  Login --> Active: token issued
  Active --> Active: renew before ttl
  Active --> Expired: ttl passes
  Expired --> Login: authenticate again
  Active --> Revoked: operator revokes
  Revoked --> Login: authenticate again
```

1. `Login` is the first call to the AppRole login endpoint, made during config-data loading.

2. In `Active`, the lifecycle-aware session manager caches the token and schedules background renewal for an eligible renewable token.

3. A successful `/v1/auth/token/renew-self` updates the TTL without issuing a new token. Vault can limit or refuse renewal.

4. In `Expired`, the remaining TTL has elapsed and Vault no longer accepts that token.

5. The arrows back to `Login` represent attempts to recover, not a guarantee that a failed read triggers reauthentication. A 403 alone does not distinguish a bad token from insufficient permissions.

6. In `Revoked`, the token has been revoked, for example by an operator or through parent-token revocation. Neither an expired nor a revoked token can be recovered by renewing it. A fresh AppRole login requires a valid SecretID.

### See It Yourself

Watch the response before watching the framework. Run `vault kv get -format=json secret/order-service` and note the shape: `data.data` holds the keys, `data.metadata.version` counts writes, and the top-level `lease_id` is empty.

In a separate diagnostic shell authenticated with the token issued to the `order-service` AppRole, run `vault token lookup` to inspect its policies, TTL, and renewability. Run `vault token capabilities secret/data/payment-service` in that same shell to see `deny`. Do not run this check with the dev root token or publish the token lookup output.

As an authorized operator, enable auditing with `vault audit enable file file_path=/vault/audit.log`, using a path writable by the Vault server. Read the secret using the workload token, then correlate the audit request and response by request ID. Use the path, successful outcome, and available authentication fields to identify the workload. This records retrieval, not subsequent use of the cached value.

On the Spring side, put breakpoints in `ConfigDataEnvironmentPostProcessor` and the `DatabaseConfig` constructor. The first shows the config-data phase; the second shows that the database properties have already been resolved by the time Spring constructs the bean. Inspect the property source names rather than printing the resolved values.

**Key points**
- Vault values are read during the config-data phase, before bean creation and before the port opens.
- The API path for key-value version 2 contains `/data/`; the CLI does not show it.
- The session manager renews a renewable token on a background thread; a new login still needs valid authentication material.

## Running Vault in Production

### The startup dependency

Vault access happens during config-data loading. For a service that requires Vault, enable `spring.cloud.vault.fail-fast=true` and separately validate that required properties are present and nonblank. A bare `vault://` import does not itself enable fail-fast. An `optional:` import does not guarantee that all connection or authentication failures are suppressed, nor does it make required bean properties optional. Test the actual failures that the degraded mode is meant to tolerate.

Pick one decision per service and write it down. A payment service should fail fast. A read-only catalogue service might start degraded and serve cached data. What must not happen is a service that starts, logs a warning, and quietly runs without its secrets until the first request fails.

### Rotating credentials while the service runs

The pool built in `DatabaseConfig` is fixed at creation. When the credential expires, Hikari opens new connections with the old username and password and PostgreSQL refuses them. Spring Cloud Vault can manage the lease and receive new credentials, but changing a property source does not change this pool. To keep serving without a restart, react to credential rotation by building a replacement pool, verifying it, and routing new work to it before draining the old pool.

```mermaid
stateDiagram-v2
  [*] --> Issued
  Issued --> Pooled: open connections
  Pooled --> Rotating: replacement issued
  Rotating --> Pooled: switch and drain
  Pooled --> Broken: too few usable connections and new logins fail
  Broken --> Rotating: get valid replacement
```

1. `Issued` is the moment Vault supplies a database username and password with a lease, whether at startup or as part of a later rotation.

2. `Issued --> Pooled` means Hikari opens connections with that credential. The example limits the pool to ten connections.

3. `Pooled --> Rotating` begins when the service receives a replacement credential. Build a candidate pool and verify that it can open a connection before sending application work to it.

4. `Rotating --> Pooled` means new work goes to the verified pool. Let work already using the old pool finish, then close it. Budget for both pools to be open during this overlap.

5. `Pooled --> Broken` can happen if the credential expires before a replacement is ready or an operator revokes the lease. New connections can fail while existing sessions keep working, so errors may appear as the pool runs out of usable connections.

6. `Broken --> Rotating` is recovery: acquire a valid replacement and verify it before resuming normal traffic. Coordinate recovery per service instance rather than making every failing request ask Vault for another credential.

### The failures that are not about secrets

A Vault node cannot serve secret reads while sealed. With a Shamir seal, authorized key holders must unseal it after restart; document that recovery procedure in the runbook. With auto-unseal, Vault can unseal itself if it can access its configured seal provider. Services configured to fail fast on required Vault reads cannot start if no usable Vault endpoint is available. Treat the unseal keys and the root token as the most sensitive material in the estate, because they are.

A synchronous Vault read adds network and processing latency to each request that needs it and makes that request depend on Vault availability. Cache values when appropriate. For static KV secrets, plan a controlled restart, polling, or an external rotation signal; writing a new KV version does not refresh a cached application value.

The secret-zero problem has no clever answer: a service that reads from Vault must first receive something that proves who it is. In Kubernetes that is the projected service-account token; on a VM it is the AppRole secret ID delivered by your provisioning tool. Anything you embed in an image is public the moment the image is.

Finally, restrict the management surface. If `/actuator/env` or a debug log line prints resolved properties, the Vault work is undone in one request. Never log the value, and keep actuator endpoints behind authentication.

**Key points**
- Decide per service whether a missing Vault fails startup or degrades the service.
- Connection lifetime is not credential lifetime; verify and switch pools before the old credential expires.
- Auto-unseal and a restricted management surface are part of the design, not operations polish.

## What Vault Is NOT

### Vault is not a config server

Vault does not provide a Git-style review workflow or Spring's profile-based configuration conventions. KV v2 can store separate documents per environment and retain versions that authorized users can compare. Writes can come from the UI, CLI, or API using narrowly scoped write permissions. Keep non-secret configuration in the config repository and secrets in Vault, and the boundary stays obvious.

### Vault does not push changes into your beans

A property read during startup is a copy. Changing the value in Vault does not update the field, does not refresh `@Value` injections, and does not reach a `@ConfigurationProperties` object that was already bound. Containment requires the issuer to invalidate the leaked credential; changing a stored KV copy does not do that. The service must separately fetch and adopt the replacement to keep working.

### Vault is not a substitute for least privilege

A token that can read every path turns Vault into one large, well-audited password file. The policy is the product. Give each workload narrowly scoped grants and short-lived tokens, enable auditing, and revoke compromised tokens promptly. A stolen token can still be used within its authorized scope while it remains valid.

**Key points**
- Vault stores secrets, not the whole configuration.
- A secret read at startup is a copy; rotation needs a re-read.
- The policy, not the encryption, is what limits the damage.

## Putting It All Together

The finished system keeps two configuration sources with different jobs and gives each workload a distinct identity for Vault access.

```mermaid
flowchart LR
  Repo["Config repo"] -->|"reviewed settings"| CS["Config Server"]
  CS -->|"configuration response"| OS["order-service pod"]
  SA["Projected service-account JWT"] -->|"mounted in pod"| OS
  OS -->|"login with JWT, then token-authenticated reads"| V["Vault"]
  V -->|"TokenReview"| K["Kubernetes API"]
  V -->|"Vault token and requested secrets"| OS
  V -->|"create and manage leased login"| PG["PostgreSQL"]
  OS -->|"connect using the issued login"| PG
```

1. `Repo` holds YAML documents with flags, URLs and timeouts, reviewed like code.

2. `CS` serves them to services that ask, from a local clone of the repository that it updates from Git on each request by default (`refresh-rate: 0`).

3. `OS`, the order service, imports both sources: `optional:configserver:` for its ordinary settings and `vault://` for its secrets.

4. `SA` is the projected JWT mounted in the pod. The order service sends it to Vault's Kubernetes login endpoint. Vault validates it through TokenReview and checks the configured Vault auth role before issuing a client token.

5. The order service then presents that Vault token when reading `secret/data/order-service` and `database/creds/order-service`. The token's effective policies, including `order-service-policy`, govern those reads.

6. `V --> PG` is the database engine using its management account to create a login. The Vault role requests a one-hour initial lease, subject to applicable limits. Revoking the issuing service token can also trigger revocation of its database leases.

7. `OS --> PG` is the pool connecting with that role. The example builds the pool once; a long-running deployment also needs the replacement and drain step before the old credential stops working.

The lesson generalises past these commands. Whenever a value would hurt if it appeared in a Git diff, a log line or a support ticket, the question is not how to encrypt it better but who should be allowed to read it, for how long, and how you would find out if someone did. Vault policies govern who can access a path, token TTLs and dynamic leases govern different lifetimes, and an enabled audit device records retrieval. The application still needs to protect any value it caches.

**Key points**
- Split configuration by intent: reviewed settings in Git, secrets in Vault.
- Give each workload a distinct Vault identity and narrowly scoped policies; use short-lived credentials where the issuer supports them.
- The value of the system is the audit trail and the short lease, both of which survive a leaked ciphertext.
