# UserDetailsService and Database Users

Mira maintains a billing application. Its first version has two accounts in Java configuration. That works for a demo, but when someone leaves the billing team, disabling their account requires a code change and a deployment.

The team moves accounts to PostgreSQL. Each row has a login name, a password hash—the encoded value used to verify a submitted password—and an enabled flag. A second table records authorities, which are strings the application uses to represent permissions.

Now a support operator can disable an account without deploying the application. But the move raises a question: which code should read the account, and which code should decide whether the person signing in has proved who they are?

The useful split is to let your code translate database rows into account information and let Spring Security verify the credentials. That gives you one place to test whether a SQL query found the right account, and another to test whether a login succeeded.

**`UserDetailsService` is Spring Security’s interface for loading an account’s stored password hash, status, and authorities by login name so an authentication provider can verify the login.**

## The Lookup Contract

Authentication establishes who is making a request. In password authentication, an authentication provider is the component that checks the submitted credentials against the stored account information. The provider needs the account before it can verify the password, but it does not need to know where the account lives.

You supply that information with `loadUserByUsername(String username)`. The method receives a login name, not the submitted password. It returns `UserDetails`, Spring Security’s representation of the account data needed for authentication. If no account matches, the method throws `UsernameNotFoundException`. It never returns `null`.

```mermaid
flowchart LR
    Name["Submitted login name"] --> Query["Account query"]
    Query -->|one account| Details["UserDetails"]
    Query -->|no account| Missing["UsernameNotFoundException"]
    Query -->|read fails| Failure["Database failure"]
```

1. **Submitted login name** is the only input to **Account query**. Password verification is a separate operation.
2. When **Account query** finds one account, the service builds **UserDetails**. A disabled account is still an account and still produces a result.
3. When **Account query** finds no account, the service throws **UsernameNotFoundException**. Absence is a normal lookup outcome.
4. When **Account query** cannot complete, the service lets the **Database failure** propagate. An unavailable database does not establish whether an account exists.

The distinction between absence and failure matters to operators, not just to callers. If a deployment loses database access and your code reports every lookup as “account not found,” an outage looks like a surge in bad logins. Keep those outcomes distinct internally without exposing account state or infrastructure errors on the sign-in page.

Decide what a login name means before you write the query. This application treats `mira` and `Mira` as distinct names and allows only a small set of characters. The database enforces uniqueness with the same comparison the lookup uses. If your product wants case-insensitive names, make lookup, account creation, and the uniqueness constraint agree. Lowercasing just one of those paths creates accounts that are hard to distinguish or impossible to reach.

**Key points**
- `UserDetailsService` looks up accounts; it does not verify passwords.
- A disabled account, a missing account, and a failed read are different outcomes.
- The database must enforce the same login-name identity rule the lookup uses.

## Build the Database Lookup

Use a small servlet application with Spring MVC, Spring Security, JDBC, and the PostgreSQL driver. JDBC is Java’s database access API; Spring’s `JdbcClient` wraps it so the query and its inputs stay visible. If your application already uses JPA, keep it. The design to preserve is that the lookup returns complete account information without requiring a database session later.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>database-accounts</artifactId>
    <version>1.0.0</version>

    <properties>
        <java.version>25</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-security</artifactId>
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
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc-test</artifactId>
            <scope>test</scope>
        </dependency>
        <dependency>
            <groupId>org.springframework.security</groupId>
            <artifactId>spring-security-test</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
</project>
```

Put the connection settings in `src/main/resources/application.yml`. These are credentials for the application’s PostgreSQL connection, not credentials for people who use the billing application. The example applies the schema explicitly, so starting the application does not change the database.

```yaml
spring:
  datasource:
    url: "${ACCOUNTS_DB_URL}"
    username: "${ACCOUNTS_DB_USER}"
    password: "${ACCOUNTS_DB_PASSWORD}"
  sql:
    init:
      mode: never
```

Put the following schema in `src/main/resources/schema.sql`. The account ID stays stable if a login name changes. The authority table’s primary key prevents duplicate grants to the same account. An account with no grants is valid: whether it can sign in and what it can do afterward are separate decisions.

```sql
create table app_account (
    id bigint generated always as identity primary key,
    login_name varchar(80) collate "C" not null unique
        check (login_name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'),
    password_hash text not null,
    enabled boolean not null
);

create table app_account_authority (
    account_id bigint not null references app_account(id) on delete cascade,
    authority varchar(80) not null
        check (authority ~ '^[A-Z][A-Z0-9_]*$'),
    primary key (account_id, authority)
);
```

A left join preserves the account row when the authority table has no matching rows. That property lets the service distinguish “this account has no permissions” from “this account does not exist,” with one query.

```mermaid
flowchart LR
    Account["Account row"] --> Join["Left join"]
    Grants["Zero or more grants"] --> Join
    Join --> Rows["Query rows"]
    Rows --> Builder["Details builder"]
    Builder --> Result["One UserDetails"]
```

1. **Account row** is the unique row for the submitted login name. It contributes the stored hash and enabled flag to **Left join**.
2. **Zero or more grants** contribute authority names to **Left join**. A lack of grants does not remove the account row.
3. **Left join** emits **Query rows**: one per grant, or one with a `NULL` authority for an existing account with no grants.
4. **Details builder** takes the account fields from the first of the **Query rows** and collects non-null authorities from all of them.
5. **One UserDetails** contains the complete account snapshot for this attempt. The caller does not need to run another query to read its authorities.

The `User` in the service below is Spring Security’s implementation of `UserDetails`; it is not a database entity. `SimpleGrantedAuthority` wraps each permission string. The service passes the stored hash through unchanged: hashing it again here would give the provider the wrong verifier.

```java
package com.example.accounts;

import java.util.Objects;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.stereotype.Service;

@Service
public class DatabaseUserDetailsService implements UserDetailsService {

    private static final String FIND_ACCOUNT = """
            select account.login_name, account.password_hash, account.enabled,
                   grant_row.authority
            from app_account as account
            left join app_account_authority as grant_row -- Keep accounts with no grants.
                on grant_row.account_id = account.id
            where account.login_name = :username
            """;

    private final JdbcClient jdbc;

    public DatabaseUserDetailsService(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public UserDetails loadUserByUsername(String username) {
        var rows = jdbc.sql(FIND_ACCOUNT)
                .param("username", username)
                .query((result, rowNumber) -> new AccountRow(
                        result.getString("login_name"),
                        result.getString("password_hash"),
                        result.getBoolean("enabled"),
                        result.getString("authority")))
                .list();

        if (rows.isEmpty()) {
            throw new UsernameNotFoundException("Account not found"); // Only an empty result means absence.
        }

        var account = rows.getFirst();
        var authorities = rows.stream()
                .map(AccountRow::authority)
                .filter(Objects::nonNull)
                .map(SimpleGrantedAuthority::new)
                .toList();

        return User.withUsername(account.loginName())
                .password(account.passwordHash())
                .disabled(!account.enabled())
                .authorities(authorities)
                .build();
    }

    private record AccountRow(
            String loginName, String passwordHash, boolean enabled, String authority) {
    }
}
```

Wire the service to `DaoAuthenticationProvider`, Spring Security’s provider for username-and-password authentication backed by `UserDetailsService`. The provider delegates password verification to a `PasswordEncoder`. A delegating encoder can read the algorithm identifier in a stored value, such as `{bcrypt}`, and use the corresponding verifier. The same encoder can produce correctly formatted hashes when provisioning accounts.

A `SecurityFilterChain` configures the security filters that run before a controller. This chain uses an explicit `ProviderManager`, the implementation of `AuthenticationManager` that dispatches authentication requests to providers. Wiring it explicitly makes it clear which service handles the form login. The `/me` endpoint requires `ACCOUNT_READ` so the example can distinguish a valid login from permission to use an endpoint.

```java
package com.example.accounts;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.authentication.AuthenticationManager;
import org.springframework.security.authentication.ProviderManager;
import org.springframework.security.authentication.dao.DaoAuthenticationProvider;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class AccountSecurity {

    @Bean
    PasswordEncoder passwordEncoder() {
        return PasswordEncoderFactories.createDelegatingPasswordEncoder();
    }

    @Bean
    AuthenticationManager accountAuthenticationManager(
            DatabaseUserDetailsService users, PasswordEncoder passwords) {
        var provider = new DaoAuthenticationProvider(users);
        provider.setPasswordEncoder(passwords);
        return new ProviderManager(provider);
    }

    @Bean
    SecurityFilterChain securityFilterChain(
            HttpSecurity http, AuthenticationManager accountAuthenticationManager)
            throws Exception {
        return http
                .authenticationManager(accountAuthenticationManager)
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers("/me").hasAuthority("ACCOUNT_READ")
                        .anyRequest().authenticated())
                .formLogin(form -> form.permitAll())
                .build();
    }
}
```

Place the entry point and controller in the same package as the lookup. The controller reads the principal—the identity established for the current request—and returns only its name. It never serializes `UserDetails`.

```java
package com.example.accounts;

import java.security.Principal;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class AccountsApplication {

    public static void main(String[] args) {
        SpringApplication.run(AccountsApplication.class, args);
    }
}

@RestController
class CurrentAccountController {

    @GetMapping("/me")
    String currentAccount(Principal principal) {
        return principal.getName();
    }
}
```

**Key points**
- Bind the login name as a parameter and load the account and its authorities in one statement.
- Use a left join when a real account may have no grants.
- Give the provider the stored hash, not the submitted password and not a new hash.

## Under the Hood

At startup, Spring Boot configures the JDBC infrastructure from `application.yml` and supplies the `JdbcClient`. Spring builds the lookup service, the encoder, the provider manager, and the security filter chain. The chain’s form-login configuration supplies a `UsernamePasswordAuthenticationFilter`. None of those steps loads Mira’s account. The login query runs when the provider asks for an account during a request.

At runtime, picture a browser posting Mira’s form to `/login`. The diagram shows a successful request after earlier filters have accepted it. The security context is the object that holds the authentication for the current request.

```mermaid
sequenceDiagram
    participant Filter as Login filter
    participant Manager as Provider manager
    participant Provider as DAO provider
    participant Lookup as Account lookup
    participant DB as PostgreSQL
    Filter->>Filter: Read form, trim username, and build token
    Filter->>Manager: Authenticate token
    Manager->>Provider: Call matching provider
    Provider->>Lookup: loadUserByUsername
    Lookup->>DB: Query account and grants
    DB-->>Lookup: Return joined rows
    Lookup-->>Provider: Return UserDetails
    Provider->>Provider: Check status and password
    Provider-->>Manager: Return authenticated token
    Manager->>Manager: Erase credentials
    Manager-->>Filter: Return authentication
    Filter->>Filter: Set and save security context
```

1. **Login filter** reads the form fields in `UsernamePasswordAuthenticationFilter.attemptAuthentication`. It trims the username, leaves a supplied password unchanged, and substitutes an empty string for either missing field. It uses those values to create an unauthenticated `UsernamePasswordAuthenticationToken`. Here, *token* means a Java object representing an authentication attempt, not something sent back to the browser.
2. **Login filter** passes the token to **Provider manager** through `AuthenticationManager.authenticate`. The filter handles the HTTP exchange; it does not query the database.
3. **Provider manager** calls **DAO provider** because the provider supports that token type. The manager has one provider in this application.
4. **DAO provider** asks **Account lookup** for the username via `loadUserByUsername`. On this path, it needs a fresh account read rather than a result kept in a user cache.
5. **Account lookup** sends the query to **PostgreSQL** through `JdbcClient`. For the named parameter in this query, Spring JDBC uses `NamedParameterJdbcTemplate` and `JdbcTemplate`. JDBC binds the login name as a value on a prepared statement instead of treating it as SQL text.
6. **PostgreSQL** returns the joined rows. The unique login constraint gives the planner an index for finding the account; the authority primary key starts with `account_id`, which can support finding its grants. The planner can still choose a different scan, particularly for a tiny table.
7. **Account lookup** maps the rows to **UserDetails** and returns it to **DAO provider**. Spring JDBC has already consumed the result and released the connection back to its pool in this login path, which has no surrounding transaction. The account snapshot is now ordinary Java data.
8. **DAO provider** checks account status and, for this eligible account, calls `PasswordEncoder.matches` with the submitted password and stored hash. `AbstractUserDetailsAuthenticationProvider` supplies the common account-check workflow; `DaoAuthenticationProvider` performs the password comparison. A matching password does not override a disabled account.
9. **DAO provider** returns an authenticated token to **Provider manager**. Its principal represents Mira, and the authentication carries the authorities used for access decisions.
10. **Provider manager** erases credentials from the successful result by default. With Spring Security’s `User` as principal, that also clears the principal’s password field. This keeps the hash out of the authentication retained for later requests; it does not wipe every copy of the string from memory.
11. **Provider manager** returns the successful authentication to **Login filter**. The filter can now finish the HTTP login without retaining the submitted password in the authentication result.
12. **Login filter** sets the authentication in a security context and saves it. The form-login flow uses the HTTP session, which is server-side state associated with the browser, so a later request can recover that context without submitting the password again.

The lookup, row mapping, and password verification all run synchronously on the thread handling this login. A slow database delays that request before password verification even begins. A slow password check delays it afterward, but does not consume a database connection in the sample. That separation is useful when diagnosing a login that takes two seconds: the total duration alone does not tell you which part to investigate.

The missing-account path differs internally from the wrong-password path. `DaoAuthenticationProvider` performs a dummy password check when the username is missing to reduce timing differences. The provider’s default behavior presents missing users as bad credentials. That is not a promise that requests take equal time: database work and the cost of verifying different stored hashes can still vary. A database exception, by contrast, means the provider could not complete authentication at all.

### See It Yourself

Temporarily add this to `application.yml` in a local environment. Watch for the prepared SQL when you submit a login. Leave parameter tracing off and do not log the returned `AccountRow`; its generated `toString()` includes the password hash.

```yaml
logging:
  level:
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

Set breakpoints at `UsernamePasswordAuthenticationFilter.attemptAuthentication`, `DatabaseUserDetailsService.loadUserByUsername`, and `DaoAuthenticationProvider.additionalAuthenticationChecks`. On a successful login, the lookup returns before the provider reaches password verification. After login, request `/me` using the same session: the controller should run without the lookup breakpoint firing again.

**Key points**
- Startup assembles the login path; the database read happens during authentication.
- The provider checks the password after the service has finished reading the account.
- Credential erasure and context persistence happen after the provider succeeds.

## Production Concerns and Pitfalls

A login spends time in two places with different limits. A connection pool keeps a reusable set of database connections; a login may have to wait to borrow one. Password verification, by contrast, is intentionally expensive and consumes compute. Scaling one resource does not automatically relieve pressure on the other.

```mermaid
flowchart TD
    Login["Login request"] --> Pool["Wait for connection"]
    Pool -->|connection available| Read["Read account"]
    Pool -->|wait expires| Failure["Database path fails"]
    Read --> Release["Release connection"]
    Release -->|read failed| Failure
    Release -->|eligible account found| Verify["Verify password"]
    Verify -->|finishes promptly| Result["Authentication result"]
    Verify -->|CPU is busy| Delay["Login takes longer"]
    Delay -->|verification finishes| Result
```

1. **Login request** reaches **Wait for connection** when the lookup starts. A full pool can make this wait much longer than the query itself.
2. When a connection is available, **Read account** runs the query. If the pool wait expires instead, **Database path fails** before any password can be verified.
3. On this nontransactional path, Spring JDBC releases the acquired connection when the query finishes or fails. If the query fails, **Database path fails** without reaching password verification.
4. When the read finds an eligible account, **Verify password** uses compute after **Release connection**, without holding the borrowed connection.
5. If **Verify password** finishes promptly, it produces an **Authentication result**. If the CPU is busy, **Login takes longer**; it reaches an **Authentication result** if verification gets time to finish.

Measure connection acquisition, query duration, and total login duration separately. If acquisition dominates, inspect whether the database is slow or other work is holding connections for too long before enlarging the pool. If verification dominates and CPUs are already busy, a larger pool does not help. Bound the amount of login work your deployment accepts rather than relying on an ever-growing wait. Avoid putting a transaction around the whole authentication flow merely to make an account’s authorities available.

### An Empty Grant List Is Not an Empty Account Lookup

An inner join may look right in development because every test account starts with at least one grant. Removing the last grant exposes the bug: the query returns no rows, and a real account is reported as missing.

```sql
select account.login_name, account.password_hash, account.enabled,
       grant_row.authority
from app_account as account
join app_account_authority as grant_row -- Wrong: drops an account with no grants.
    on grant_row.account_id = account.id
where account.login_name = :username;
```

The right query uses `left join`, and the mapper discards the null authority, not the account. This joined read is a good fit for a bounded set of grants. It repeats the account fields for every grant. If some accounts have thousands of grants, measure the result size before reusing this shape. A second purpose-built query can avoid repetition, but it costs another round trip and requires you to decide how consistent the two reads must be.

### Do Not Report a Database Outage as a Bad Login

The following wrapper is deliberately not registered as a bean. It looks like a way to keep errors generic, but it changes the meaning of a database failure in the wrong layer.

```java
package com.example.accounts;

import org.springframework.dao.DataAccessException;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;

final class MaskingUserDetailsService implements UserDetailsService {

    private final DatabaseUserDetailsService delegate;

    MaskingUserDetailsService(DatabaseUserDetailsService delegate) {
        this.delegate = delegate;
    }

    @Override
    public UserDetails loadUserByUsername(String username) {
        try {
            return delegate.loadUserByUsername(username);
        } catch (DataAccessException failure) {
            throw new UsernameNotFoundException("Account not found"); // Wrong: the read did not succeed.
        }
    }
}
```

The right lookup has no such catch block: it throws `UsernameNotFoundException` only for an empty result. Keep the browser’s error message generic, but count backend failures separately from rejected credentials. Use bounded labels such as failure category, not the submitted username. Never include raw passwords or stored hashes in logs or metrics.

### A Database Change Does Not Rewrite an Existing Login

Disabling an account affects a fresh login. It does not reach into a previously saved security context and remove it. The same is true when you take away `ACCOUNT_READ`: a signed-in browser may still have the authority as it stood at login. Password changes do not automatically rewrite that state either.

If your product requires immediate revocation, make invalidating affected sessions part of the account-change operation. If revocation can wait, document the acceptable window. Adding an incidental database read to one controller does not solve the problem for the rest of the application.

**Key points**
- Diagnose database wait and password-check cost as separate bottlenecks.
- Preserve accounts with zero grants, and distinguish missing accounts from failed reads.
- Treat changes to active sessions as a separate requirement from changes to account rows.

## What UserDetailsService Is NOT

The lookup is easiest to maintain when each surrounding component owns a different decision.

```mermaid
flowchart LR
    Provider["Authentication provider"] -->|load account| Lookup["UserDetailsService"]
    Provider -->|verify password| Encoder["PasswordEncoder"]
    Rules["Authorization rule"] -->|read current identity| Context["Security context"]
```

1. **Authentication provider** calls **UserDetailsService** to get stored account facts. Loading those facts is not a successful login.
2. **Authentication provider** calls **PasswordEncoder** to verify the submitted password using the stored hash. The lookup has no submitted password to compare.
3. **Authorization rule** reads the current authentication from the **Security context**. It does not ask the lookup whether the current request is allowed.

### Not an Authentication Manager

Calling `loadUserByUsername("mira")` from a controller establishes only that an account exists. It does not prove who sent the request and must not be used to sign them in. Let the configured authentication path verify credentials and establish the security context.

### Not a Password Encoder or Account Writer

Account creation and password reset produce a new encoded value and write it to the database. The login lookup reads that value. Combining these operations makes a read path responsible for writes, complicates diagnosis, and can turn an ordinary login attempt into a surprising database change.

### Not an Authorization Rule or a Live Account View

Authorization decides what an authenticated caller can do. The lookup supplies authority strings such as `ACCOUNT_READ`; the request rule gives those strings meaning. A caller may sign in without that grant and receive a forbidden response from `/me`. The rule uses the current authentication, which is why a grant change in the database is not necessarily visible in an existing session.

**Key points**
- Finding an account does not authenticate the caller.
- Provisioning writes password hashes; the lookup reads them.
- Authorization rules consume the current authentication, not live account rows.

## Putting It All Together

Test the boundary the application actually uses: submit the login form with a database account, then make a second request with the resulting session. A test that installs a mock principal can help check a controller rule, but it cannot tell you whether the real provider read the right row, received the right hash, or preserved an account without grants.

```mermaid
flowchart TD
    Login["Form login"] --> Verify["Account and password check"]
    Verify -->|fails| Rejected["No new authentication saved"]
    Verify -->|passes| Session["Authenticated session"]
    Session --> Endpoint["GET /me"]
    Endpoint -->|has ACCOUNT_READ| Name["Return login name"]
    Endpoint -->|no ACCOUNT_READ| Forbidden["Return HTTP 403"]
```

1. **Form login** starts **Account and password check**. The application looks up the account and verifies the supplied password on the successful path.
2. If **Account and password check** fails, there is **No new authentication saved**. The fresh session used in the test remains unauthenticated. A failed re-login is not session revocation: an earlier authentication can remain saved in an existing session.
3. If **Account and password check** passes, the **Authenticated session** carries the security context.
4. The test reuses **Authenticated session** for **GET /me** instead of submitting the password again.
5. If **GET /me** sees `ACCOUNT_READ`, the controller can **Return login name**. Without the grant, the authorization rule handles the request and can **Return HTTP 403** before the controller runs.

For a local run, start a disposable PostgreSQL 19 instance and apply the schema once. These credentials are only for the local database. Run the readiness command again if it reports that the server is not yet accepting connections.

```bash
docker run --rm --detach --name accounts-postgres \
  --publish 127.0.0.1:55432:5432 \
  --env POSTGRES_DB=accounts \
  --env POSTGRES_USER=accounts \
  --env POSTGRES_PASSWORD=accounts-local \
  postgres:19

docker exec accounts-postgres pg_isready -h 127.0.0.1 -U accounts -d accounts

docker exec -i accounts-postgres \
  psql -v ON_ERROR_STOP=1 -U accounts -d accounts \
  < src/main/resources/schema.sql

export ACCOUNTS_DB_URL=jdbc:postgresql://localhost:55432/accounts
export ACCOUNTS_DB_USER=accounts
export ACCOUNTS_DB_PASSWORD=accounts-local
```

Put this test in `src/test/java/com/example/accounts/DatabaseLoginTests.java`. The requests run synchronously through the application’s security filters, without a listening HTTP server. The test supplies a valid CSRF token, which is the value the form uses to show that the submission belongs to its browser session. Each test encodes its fixture password with the configured encoder. The surrounding test transaction rolls back the fixture rows afterward.

```java
package com.example.accounts;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.assertj.MockMvcTester;
import org.springframework.transaction.annotation.Transactional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;

@SpringBootTest
@AutoConfigureMockMvc
@Transactional
class DatabaseLoginTests {

    private static final String FIXTURE_PASSWORD = "billing-test-password";

    private final JdbcClient jdbc;
    private final PasswordEncoder passwords;
    private final MockMvc mockMvc;
    private final MockMvcTester mvc;

    @Autowired
    DatabaseLoginTests(JdbcClient jdbc, PasswordEncoder passwords,
            MockMvc mockMvc, MockMvcTester mvc) {
        this.jdbc = jdbc;
        this.passwords = passwords;
        this.mockMvc = mockMvc;
        this.mvc = mvc;
    }

    @Test
    void correctPasswordAndGrantReachTheController() throws Exception {
        insertAccount("mira", true);
        var session = signIn("mira", FIXTURE_PASSWORD);

        assertThat(mvc.get().uri("/me").session(session))
                .hasStatusOk()
                .hasBodyTextEqualTo("mira");
    }

    @Test
    void wrongPasswordLeavesTheCallerUnauthenticated() throws Exception {
        insertAccount("mira", true);
        var session = signIn("mira", "different-password");

        assertThat(mvc.get().uri("/me").session(session))
                .hasStatus(HttpStatus.FOUND);
    }

    @Test
    void accountWithoutGrantsCanSignInButCannotRead() throws Exception {
        insertAccount("ren", false);
        var session = signIn("ren", FIXTURE_PASSWORD);

        assertThat(mvc.get().uri("/me").session(session))
                .hasStatus(HttpStatus.FORBIDDEN);
    }

    private void insertAccount(String loginName, boolean canRead) {
        jdbc.sql("""
                insert into app_account (login_name, password_hash, enabled)
                values (:loginName, :passwordHash, true)
                """)
                .param("loginName", loginName)
                .param("passwordHash", passwords.encode(FIXTURE_PASSWORD))
                .update();

        if (canRead) {
            jdbc.sql("""
                    insert into app_account_authority (account_id, authority)
                    select id, 'ACCOUNT_READ' from app_account
                    where login_name = :loginName
                    """)
                    .param("loginName", loginName)
                    .update();
        }
    }

    private MockHttpSession signIn(String loginName, String password) throws Exception {
        var result = mockMvc.perform(post("/login")
                        .session(new MockHttpSession())
                        .param("username", loginName)
                        .param("password", password)
                        .with(csrf()))
                .andReturn();
        return (MockHttpSession) result.getRequest().getSession(false);
    }
}
```

```bash
mvn test
```

The last two tests guard different failures. A wrong password leaves the caller unauthenticated, so visiting `/me` redirects to sign-in. A correct password for an account with no grants produces an authenticated caller, so `/me` returns `403`. If you replace the left join with an inner join, the last test sees a redirect instead. That is the behavior the lookup contract was designed to preserve.

**Key points**
- Test form submission against real database rows instead of bypassing authentication with a mock principal.
- Check a protected request after login to distinguish rejected credentials from insufficient authority.
- A good lookup returns the account facts once and leaves password verification and access decisions to Spring Security.
