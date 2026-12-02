# Password Encoding

Maya maintains a Spring Boot expense portal. When an employee signs in, the portal looks up the employee’s account and compares the submitted password with the value in the `password` column. Support can recover a forgotten password by reading that column. So can anyone who gets a copy of the database.

Maya considers encrypting the passwords. Encryption makes data unreadable without a key, but the portal would still have a way to recover every original password. Sign-in needs a yes-or-no answer. It never needs the original password back.

She changes the registration path to store a password verifier: a value that lets the portal test a guess without decrypting anything. Two employees who choose the same password will almost certainly get different stored values because each encoding draws a fresh random salt. Support replaces password recovery with password reset.

Six months later, Maya raises the work required to check a password. Employees don’t all have to reset their passwords that morning. The portal can verify an older stored value and replace it after the employee signs in successfully.

**Password encoding is the use of a deliberately expensive, one-way function to turn a password into a stored verifier that can check a future submission without recovering the original.**

## Store a Verifier, Not a Password

A password hash is the result of applying a one-way function to a password. One-way does not mean impossible to guess: anyone with the stored value can try a candidate and see whether it matches. An *offline attack* is guessing against a stolen copy of the data, without sending requests to your application. Your sign-in rate limits do not apply to that copy.

A password hashing algorithm makes each guess expensive. BCrypt, the algorithm used in this lesson, takes a password, a *salt*, and a *cost*. A salt is a fresh random value generated for each encoding. Different salts normally make the same password produce different stored values. A BCrypt result computed for one salt cannot ordinarily be reused to check a verifier with a different salt. The cost controls how much computation each guess requires. Neither the salt nor the cost needs to be secret.

```mermaid
flowchart LR
    A["New password"] --> B["BCrypt encoding"]
    S["Fresh salt"] --> B
    B --> C["Stored verifier"]
    C --> D["BCrypt check"]
    P["Submitted password"] --> D
    D --> R["Match or mismatch"]
```
1. New password goes to BCrypt encoding when an account is created or its password changes.
2. The encoder generates a fresh random salt internally. Two encodings of the same password will almost certainly use different salts.
3. BCrypt encoding produces Stored verifier, which carries the salt, cost, and hash result. That is what goes into the account record.
4. Stored verifier goes to BCrypt check at sign-in. It supplies the salt and cost used when the verifier was created.
5. Submitted password also goes to BCrypt check. BCrypt uses it to recompute the result with those stored parameters.
6. BCrypt check returns Match or mismatch. It does not return a recovered password.

Spring Security calls the interface `PasswordEncoder`. Its name can be misleading: this is not a reversible representation like Base64. `encode` creates a verifier. `matches` checks a submitted password against a verifier. `upgradeEncoding` tells the caller whether a stored value should be replaced under the encoder’s current policy; it does not write anything.

The wrong way to check a password is to encode the submission and compare the resulting strings. `encode` generates a new salt. The right way is to call `matches`, which uses the salt from the stored verifier.

```java
package com.example.passwords;

import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;

public final class PasswordCheckDemo {

    private PasswordCheckDemo() {
    }

    public static void main(String[] args) {
        PasswordEncoder encoder = new BCryptPasswordEncoder(12);
        String password = "copper-lantern-finch";
        String storedVerifier = encoder.encode(password);

        System.out.println(encoder.encode(password).equals(storedVerifier)); // Wrong: new salt
        System.out.println(encoder.matches(password, storedVerifier)); // Right: stored salt
        System.out.println(encoder.matches("wrong-password", storedVerifier));
    }
}
```

The expected results are `false`, `true`, and `false`. The first comparison could succeed if the random salt repeated; it is not a valid authentication check either way. The fixed password is demonstration data, not something to put in application code.

BCrypt is a reasonable choice when you need compatibility with existing BCrypt accounts and can support its input and compute limits. For a new system without that compatibility requirement, consider Argon2id, a password hashing algorithm that requires tunable memory as well as computation. The choice changes what you must measure under load, not the rule that sign-in must use `matches`.

**Key points**
- Store the verifier, not the original password or a reversible copy.
- Draw a fresh random salt for every encoding; it does not need to be secret. The cost makes each guess expensive.
- Use `matches` for verification and `upgradeEncoding` to detect outdated verifiers.

## Connect Encoding to Account Creation and Sign-In

The portal needs one encoding policy for three paths: creating accounts, checking passwords, and replacing outdated verifiers. If registration writes a format that sign-in cannot read, you have a production outage even though each path works on its own.

A `DelegatingPasswordEncoder` stores an algorithm identifier in front of the verifier. A portal record begins with `{bcrypt}`, followed by the BCrypt value, whose header can begin with `$2a$12$` for revision `2a` and cost `12`. The Spring identifier chooses an encoder. The BCrypt header lets that encoder read the parameters for this particular record.

```mermaid
flowchart TD
    R["Account registration"] --> E["Portal password encoder"]
    E --> D["Account database"]
    L["Sign-in check"] --> D
    D --> M["Stored verifier"]
    M --> C["Encoder chosen by ID"]
    C --> V["Check with stored cost"]
```
1. Account registration sends the new password to Portal password encoder.
2. Portal password encoder uses its configured write algorithm and sends the resulting verifier to Account database through the registration service.
3. Sign-in check reads the account from Account database.
4. Account database supplies Stored verifier alongside the account details needed for sign-in.
5. Stored verifier supplies the prefix for Encoder chosen by ID, so older records can select a supported reader even after the write policy changes.
6. Encoder chosen by ID performs Check with stored cost. Checking an older verifier does not require guessing what the old application configuration was.

Start with a short, explicit list of accepted formats. This application accepts only `{bcrypt}` and writes new values with cost `12`. Treat `12` as an example, not as a performance recommendation for your deployment. A Spring bean is an object the application context creates and makes available for injection. Register the policy as a bean so callers share it.

```java
package com.example.passwords;

import java.util.Map;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.crypto.password.DelegatingPasswordEncoder;

@Configuration(proxyBeanMethods = false)
public class PasswordEncodingConfiguration {

    @Bean
    public PasswordEncoder passwordEncoder() {
        return new DelegatingPasswordEncoder(
                "bcrypt", Map.of("bcrypt", new BCryptPasswordEncoder(12)));
    }
}
```

The database example uses Spring JDBC. `JdbcClient` executes parameterized SQL, where a named placeholder such as `:verifier` binds a value separately from the SQL text. Use a database migration, a versioned schema change, to create the table before serving requests. The primary key enforces unique usernames, even when two registration requests arrive at the same time.

```sql
CREATE TABLE portal_account (
    username text PRIMARY KEY,
    password_verifier text NOT NULL,
    enabled boolean NOT NULL DEFAULT true
);
```

Apply this application’s password input policy before encoding. BCrypt has a 72-byte password limit; bytes and Java string length are not the same. This example rejects an oversized new password rather than silently truncating it. The defensive size check on `String.length()` avoids converting an arbitrarily large input to a byte array; the UTF-8 check then enforces the actual byte boundary. A real portal also needs a minimum-length policy and should check it here, independently of the algorithm limit.

```java
package com.example.passwords;

import java.nio.charset.StandardCharsets;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;

@Service
public class AccountRegistration {

    private final JdbcClient jdbc;
    private final PasswordEncoder passwordEncoder;

    public AccountRegistration(JdbcClient jdbc, PasswordEncoder passwordEncoder) {
        this.jdbc = jdbc;
        this.passwordEncoder = passwordEncoder;
    }

    public void register(String username, String password) {
        if (password.isEmpty() || password.length() > 72
                || password.getBytes(StandardCharsets.UTF_8).length > 72) {
            throw new IllegalArgumentException("Password must fit within 72 UTF-8 bytes");
        }

        String verifier = passwordEncoder.encode(password); // Store only this value.
        jdbc.sql("""
                INSERT INTO portal_account (username, password_verifier)
                VALUES (:username, :verifier)
                """)
                .param("username", username)
                .param("verifier", verifier)
                .update();
    }
}
```

For sign-in, `UserDetailsService` loads an account by name. It does not receive the submitted password. It returns `UserDetails`, Spring Security’s view of the account, containing its stored verifier, account status, and authorities. An authority is a named permission assigned to that account; this example gives every employee the same one.

The same database adapter implements `UserDetailsPasswordService`, the interface Spring Security can call to persist an upgraded verifier. The update compares the old verifier as well as the username. This is a *compare-and-set* update: it replaces the value only if the record still contains the value that was verified. A concurrent password reset must not be overwritten by a sign-in that started earlier.

```java
package com.example.passwords;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.authentication.BadCredentialsException;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsPasswordService;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.stereotype.Repository;

@Repository
public class PortalAccounts implements UserDetailsService, UserDetailsPasswordService {

    private final JdbcClient jdbc;

    public PortalAccounts(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public UserDetails loadUserByUsername(String username) {
        return jdbc.sql("""
                SELECT username, password_verifier, enabled
                FROM portal_account WHERE username = :username
                """)
                .param("username", username)
                .query((row, rowNumber) -> User.withUsername(row.getString("username"))
                        .password(row.getString("password_verifier"))
                        .authorities("EXPENSE_PORTAL")
                        .disabled(!row.getBoolean("enabled"))
                        .build())
                .optional()
                .orElseThrow(() -> new UsernameNotFoundException("Account not found"));
    }

    @Override
    public UserDetails updatePassword(UserDetails user, String newPassword) {
        int updated = jdbc.sql("""
                UPDATE portal_account SET password_verifier = :replacement
                WHERE username = :username AND password_verifier = :previous
                  AND enabled = true
                """)
                .param("replacement", newPassword)
                .param("username", user.getUsername())
                .param("previous", user.getPassword()) // Do not overwrite a reset.
                .update();

        if (updated != 1) {
            throw new BadCredentialsException("Sign-in could not be completed");
        }
        return User.withUserDetails(user).password(newPassword).build();
    }
}
```

The name `newPassword` comes from the interface. Here it contains an already encoded replacement, so do not call `encode` on it. The compare-and-set policy deliberately fails sign-in if a concurrent update wins. Two simultaneous upgrades can therefore cause one request to fail; a fresh attempt reads the current value. This guard protects the upgrade write. It is not a general guarantee that a password reset revokes sign-ins already in progress or sessions already issued.

An authentication provider is the component that checks a particular kind of credential. `DaoAuthenticationProvider` checks a username and password using `UserDetailsService`. Wire it explicitly so the write path and the verification path use the same encoder, and so the provider knows who can save an upgrade. Give the chain its own `ProviderManager` for this provider. Otherwise the chain's manager falls back to Boot's global manager, which Boot builds from the same beans, and that manager would repeat a failed check: a second hash for every wrong password, and a fresh retry after a lost upgrade race. A `SecurityFilterChain` defines the filters that handle web security for matching requests; this example enables form sign-in and requires authentication for application requests.

```java
package com.example.passwords;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.authentication.ProviderManager;
import org.springframework.security.authentication.dao.DaoAuthenticationProvider;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class PortalSecurityConfiguration {

    @Bean
    public SecurityFilterChain portalSecurity(
            HttpSecurity http, PortalAccounts accounts, PasswordEncoder passwordEncoder)
            throws Exception {
        DaoAuthenticationProvider provider = new DaoAuthenticationProvider(accounts);
        provider.setPasswordEncoder(passwordEncoder);
        provider.setUserDetailsPasswordService(accounts);

        return http.authenticationManager(new ProviderManager(provider))
                .authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
                .formLogin(Customizer.withDefaults())
                .build();
    }
}
```

**Key points**
- The `{id}` prefix selects a reader; the verifier itself carries its algorithm parameters.
- Encode once at the account-write boundary, and configure the provider to check that same format.
- Use a conditional upgrade write so an earlier sign-in cannot overwrite a newer password.

## Under the Hood

At startup, Spring creates the encoder, account adapter, and filter chain. `DelegatingPasswordEncoder` holds a lookup map from an identifier such as `bcrypt` to a `PasswordEncoder`, plus the identifier to use when writing. The security configuration gives the chain a dedicated `ProviderManager` that holds `DaoAuthenticationProvider` and has no parent manager. Creating those objects does not hash each account’s password or read all the users into memory.

At run time, the form sign-in path begins with `UsernamePasswordAuthenticationFilter`. It extracts the submitted username and password and calls an `AuthenticationManager` with an unauthenticated `UsernamePasswordAuthenticationToken`. A token here is a Java object carrying authentication data, not a bearer token sent to an API. `ProviderManager`, the usual implementation of `AuthenticationManager` for this path, selects a provider that supports the token.

The diagram traces a successful check for an enabled employee. The optional upgrade branch is shown because it explains why an otherwise read-heavy sign-in can perform a database write.

```mermaid
sequenceDiagram
    participant F as Login filter
    participant M as Provider manager
    participant P as DAO provider
    participant A as Portal accounts
    participant E as Password encoder
    F->>M: Authenticate submitted token
    M->>P: Check supported token
    P->>A: Load account by username
    A-->>P: Return stored verifier
    P->>E: Match submission to verifier
    E-->>P: Return match
    P->>E: Check upgrade policy
    E-->>P: Return upgrade decision
    opt Upgrade needed
        P->>E: Encode with current policy
        E-->>P: Return new verifier
        P->>A: Replace previous verifier
        A-->>P: Return updated account
    end
    P-->>M: Return authenticated token
    M-->>F: Return token without credentials
```
1. Login filter sends the submitted token to Provider manager on the servlet request thread.
2. Provider manager calls DAO provider because it supports this kind of token.
3. DAO provider asks Portal accounts to load the user by username. Portal accounts queries the database and maps the row to `UserDetails`.
4. Portal accounts returns the account and its stored verifier. The provider has the submitted password separately, from the token.
5. DAO provider asks Password encoder to match the submitted password to the stored verifier. The delegating encoder selects BCrypt by the prefix and passes it the rest of the value.
6. Password encoder returns a successful match. A mismatch would stop the success path before any upgrade.
7. DAO provider asks Password encoder whether the verifier needs an upgrade, as part of creating the successful authentication result.
8. Password encoder returns the upgrade decision. For this configuration, a BCrypt verifier with a lower stored cost needs an upgrade.
9. In the Upgrade needed branch, DAO provider gives Password encoder the just-verified submission and asks it to encode the password with the current policy.
10. Password encoder returns a new verifier with a fresh salt and the current cost.
11. DAO provider asks Portal accounts to replace the previous verifier. The SQL update only writes if the old value still matches.
12. Portal accounts returns the updated account. If its conditional write fails, it throws instead, and this request does not complete the success path.
13. DAO provider returns an authenticated token to Provider manager. It contains the principal, meaning the identified account, and its authorities.
14. Provider manager returns the token to Login filter after erasing credentials under its default policy. The filter can then complete sign-in; the returned authentication is not a place to keep the submitted password.

More precisely, `AbstractUserDetailsAuthenticationProvider` supplies the template for checking the account. With the default configuration used here there is no effective user cache: the provider loads the account for the check. The template runs account-status checks before it calls `DaoAuthenticationProvider.additionalAuthenticationChecks`. That method checks the submitted credentials with `PasswordEncoder.matches`. The template also checks whether the credentials are expired before proceeding to the success path.

`DelegatingPasswordEncoder.matches` reads the `{id}` prefix and looks it up in its map. For `{bcrypt}`, it passes the BCrypt value without the prefix to `BCryptPasswordEncoder.matches`. That encoder uses the salt and cost from the stored value, not the cost from the bean configuration, to recompute the result. Its configured strength matters when writing a new verifier and when deciding whether a stored cost is too low.

A missing username follows a different path. `DaoAuthenticationProvider` uses a dummy verifier to perform password-check work even when the lookup finds no row. By default the provider reports a missing username as bad credentials. This narrows one timing difference between a missing account and a wrong password for an existing account. It does not make all account states, database paths, or stored work factors take the same time.

The password check runs on the thread doing authentication. Neither the encoder map nor the provider moves hashing to a background worker. Unlike waiting for an external service, BCrypt computation consumes CPU while the request waits. On an upgrade, the same request pays for both the old check and the new encoding. The registration method computes its verifier before sending the `INSERT`; do not wrap expensive hashing in a database transaction unless there is a concrete reason to hold one open across that work.

### See It Yourself

In a development environment, first create a disposable account with the encoder configured at cost `10`. Restart with cost `12` and put breakpoints in `DaoAuthenticationProvider.additionalAuthenticationChecks`, `DelegatingPasswordEncoder.matches`, and `PortalAccounts.updatePassword`. Sign in with a wrong password, then a correct one, then the correct one again. The update breakpoint should be reached only on the first successful sign-in.

For the stored state, run this query before and after that successful sign-in. It shows only the prefix, revision, and cost, not the full verifier. For the format written by this lesson’s encoder, expect `{bcrypt}$2a$10$` to become `{bcrypt}$2a$12$`.

```sql
SELECT username, left(password_verifier, 15) AS format_and_cost
FROM portal_account
WHERE username = 'maya';
```

**Key points**
- Startup builds the policy and provider; a sign-in request performs the check.
- Matching uses the stored parameters, while replacement encoding uses the current policy.
- A successful upgrade adds another hash and a conditional write to the request.

## Plan for Load, Bad Data, and Migration

Choose a cost by measuring on the same CPU allocation your application receives in production. Test concurrent sign-ins with the expected mix of existing, missing, and disabled accounts, plus successful upgrades. Watch CPU saturation, the number of sign-ins waiting, and tail latency: the response times experienced by the slowest requests. Raising BCrypt’s cost by one makes its core hash work roughly twice as expensive. That does not imply that the whole request takes twice as long.

Protect the work *before* an expensive password check. A per-source or per-account rate limit controls how often a caller can try. A separate concurrency limit caps how many expensive checks an instance performs at once. Measure limits against legitimate traffic, including employees sharing a network address. Without a cap on concurrent work, many different account names can defeat a limit keyed only by username. With an unbounded queue, overload turns into delayed timeouts and retries instead of a prompt rejection.

```mermaid
flowchart TD
    A["Sign-in attempt"] --> B{"Capacity available"}
    B -->|No| R["Reject promptly"]
    B -->|Yes| C["Check stored verifier"]
    C --> D{"Password matches"}
    D -->|No| F["Generic sign-in failure"]
    D -->|Yes| G["Continue sign-in"]
```
1. Sign-in attempt reaches Capacity available before it starts expensive authentication work. Admission checks apply even when the username does not exist.
2. If Capacity available says No, Reject promptly avoids adding another waiting check to an overloaded instance.
3. If Capacity available says Yes, Check stored verifier performs the admitted work on the authentication path.
4. Check stored verifier leads to Password matches, the result of the credential check.
5. If Password matches says No, Generic sign-in failure avoids confirming whether the username exists.
6. If Password matches says Yes, Continue sign-in allows the account checks and any required upgrade to finish before the request succeeds.

Put a request-size limit at the web boundary as well as a password policy at the account-write boundary. Test multibyte inputs and the exact size boundary for the chosen encoder. When migrating an existing system, do not assume its earlier password-length rules matched yours. If an old algorithm or implementation accepted inputs that the new write algorithm cannot represent, use a reset path rather than silently truncating the original submission during upgrade.

Treat unknown or missing `{id}` prefixes as bad stored data unless you have planned otherwise. For a non-null verifier with no recognized ID, `DelegatingPasswordEncoder` throws `IllegalArgumentException` by default; you cannot rely on this to look like an ordinary wrong password. Catch format problems at the account-data boundary or detect and repair them before traffic reaches the new code. Log a safe diagnostic about the invalid format, not the verifier itself. Do not configure a plaintext fallback to hide a migration error.

You can inventory formats and costs in PostgreSQL without returning complete verifiers or arbitrary prefixes. The query below groups rows by their leading text only when it matches a known BCrypt header and counts everything else under a fixed label.

```sql
SELECT CASE
           WHEN password_verifier ~ '^[{]bcrypt[}][$]2[aby][$][0-9]{2}[$]'
               THEN left(password_verifier, 15)
           ELSE 'unrecognized'
       END AS verifier_format,
       count(*) AS accounts
FROM portal_account
GROUP BY 1
ORDER BY 1;
```

This version of the query emits a prefix only for the recognized tagged BCrypt header; it does not prove that the rest of the verifier is valid. Sample validation of record structure belongs in a controlled migration process, not in a dashboard that exposes stored verifier data.

When switching algorithms during a rolling deployment, first ship a reader that accepts both formats to every instance. Then change the writer. An old instance that cannot read the new format would otherwise reject a user just upgraded by a newer instance. Keep any rollback version able to read values already written. A cost-only change within BCrypt does not require a new identifier because the stored cost travels with the verifier. Even then, avoid leaving old and new write policies running indefinitely.

Finally, upgrading on sign-in does nothing for dormant accounts. Track the remaining old formats and decide when to force a reset. A database leak changes the decision: upgrading a live row does not take away the stolen copy. Follow your incident response process and reset affected passwords when required rather than waiting for the next voluntary sign-in.

**Key points**
- Measure the old check plus new write under concurrency, not just one BCrypt call in isolation.
- Bound incoming work before hashing and keep password material out of diagnostics.
- Deploy new readers before new writers, and plan resets for accounts that never return.

## What Password Encoding Is NOT

Three practices can look like password protection without supplying what the portal needs: reversible storage, a cheap digest, and encoding at the wrong boundary.

```mermaid
flowchart TD
    A["Password handling choice"] --> B["Reversible storage"]
    A --> C["Fast digest"]
    A --> D["Encode stored value again"]
    B --> E["Original can be recovered"]
    C --> F["Guesses stay cheap"]
    D --> G["Original no longer matches"]
```
1. Password handling choice is where you decide what the application will store and what it will verify.
2. Choosing Reversible storage leads to Original can be recovered. Legitimate access to a decryption key becomes the ability to recover passwords.
3. Choosing Fast digest leads to Guesses stay cheap. The stored value can still be tested offline, and each test costs little.
4. Choosing Encode stored value again leads to Original no longer matches. The new verifier checks the previous stored string as its input, not the user’s password.

### Not Encryption or Base64

Base64 represents bytes as text and requires no key to reverse. Encryption does require a key, but the holder of that key can still recover the original. Either approach gives the portal a capability it does not need. For a forgotten password, verify that the employee is entitled to reset the account, then encode the replacement. Do not design a support function that retrieves the old password.

### Not a Fast Digest

A digest function such as SHA-256 is designed to compute a fixed-size result efficiently. That efficiency is useful for checking whether a downloaded file changed. It works against password storage, where you want every guess against a stolen copy to consume meaningful resources. Adding a salt to a single SHA-256 digest does not make the digest expensive. Choose a password hashing algorithm with a work parameter instead.

### Not a Second Pass Over a Stored Hash

You cannot upgrade a BCrypt record by feeding its stored value into the new encoder. The encoder treats that value as the password. You need a fresh password from the user, either a successful submission or a new password chosen in a verified reset flow.

```java
package com.example.passwords;

import org.springframework.security.crypto.password.PasswordEncoder;

public final class PasswordUpgradeExample {

    private PasswordUpgradeExample() {
    }

    public static String wrongReplacement(PasswordEncoder encoder, String storedVerifier) {
        return encoder.encode(storedVerifier); // Hashes the verifier, not the password.
    }

    public static String verifiedReplacement(
            PasswordEncoder encoder, String submittedPassword, String storedVerifier) {
        if (!encoder.matches(submittedPassword, storedVerifier)) {
            throw new IllegalArgumentException("Password did not match");
        }
        return encoder.upgradeEncoding(storedVerifier)
                ? encoder.encode(submittedPassword) // Use the verified submission.
                : storedVerifier;
    }
}
```

The second method illustrates the decision, not an extra step to add to `PortalAccounts`. The provider already does this check and passes only the replacement verifier to `updatePassword`. Calling the helper there would check credentials at the wrong boundary and duplicate work.

**Key points**
- Base64 is reversible without a key; encryption is reversible with one.
- A salted fast digest is still fast to guess against.
- Upgrade from a verified submission, never from the previous stored string.

## Putting It All Together

The portal now has two rules at its boundaries. Anything that sets a password validates and encodes it before writing. Anything that signs a user in delegates verification to the provider, which can request a conditional replacement after a successful check. The database does not need to understand BCrypt to enforce that write condition.

```mermaid
flowchart LR
    A["Register account"] --> B["Save verifier"]
    B --> C["Sign in"]
    C --> D{"Upgrade needed"}
    D -->|No| E["Keep current verifier"]
    D -->|Yes| F["Replace if unchanged"]
    F --> G["Next sign-in uses new cost"]
```
1. Register account validates the new password and hands it to the encoder.
2. Save verifier writes the encoded value, not the original password, to the account row.
3. Sign in reads that row and checks the submitted password against its verifier.
4. After a successful check, Upgrade needed compares the stored format and parameters with the write policy.
5. If Upgrade needed says No, Keep current verifier leaves the row alone; routine sign-ins need no password update.
6. If Upgrade needed says Yes, Replace if unchanged writes a verifier made from the verified submission, provided no other request changed the credential.
7. After the conditional write succeeds, Next sign-in uses new cost because the new verifier carries that cost in its header.

Test the migration contract before you ship it. A test can use low BCrypt costs to prove the behavior without spending production amounts of CPU. This test checks that a new encoder still reads old records, identifies them for replacement, rejects wrong passwords, and recognizes its own output as current.

```java
package com.example.passwords;

import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.DelegatingPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PasswordEncodingTest {

    @Test
    void currentPolicyReadsAndReplacesAnOlderVerifier() {
        PasswordEncoder previous = bcryptAt(4);
        PasswordEncoder current = bcryptAt(5);
        String password = "copper-lantern-finch";
        String oldVerifier = previous.encode(password);

        assertTrue(current.matches(password, oldVerifier));
        assertFalse(current.matches("wrong-password", oldVerifier));
        assertTrue(current.upgradeEncoding(oldVerifier));

        String replacement = current.encode(password);
        assertNotEquals(oldVerifier, replacement);
        assertTrue(current.matches(password, replacement));
        assertFalse(current.upgradeEncoding(replacement));
    }

    private static PasswordEncoder bcryptAt(int cost) {
        return new DelegatingPasswordEncoder(
                "bcrypt", Map.of("bcrypt", new BCryptPasswordEncoder(cost)));
    }
}
```

This test proves compatibility between two encoding policies. It does not prove the database update is safe. For that, test the account adapter with PostgreSQL: load a user, replace the verifier through the reset path, and attempt an upgrade using the previously loaded `UserDetails`. Assert that the upgrade fails and the reset verifier remains in the row. At the provider boundary, also verify that a wrong password never triggers an update and a successful sign-in with an outdated verifier triggers one.

Before raising the production cost, run a mixed-traffic load test with old and current records. Inspect both how long requests wait and how much CPU they consume. The rollout is ready when you know a new instance can read existing records, a rollback instance can read records already written, and a burst of sign-ins cannot use all the capacity your portal needs to serve expenses.

**Key points**
- Test old-format reads, upgrade decisions, and the race with password reset separately.
- Do not confuse a low-cost compatibility test with a production capacity test.
- A password verifier is a format your application must keep reading for as long as it remains stored.
