# Encryption, Hashing and Signing

A claims service stores bank account details and sends payout instructions to a payments partner. The team starts by hashing both values. That seems tidy until a support agent needs to retrieve an account number and the partner asks how it can tell whether a payout instruction really came from the claims service.

A hash turns bytes into a fixed-length value called a digest. It does not give the service a way to recover an account number. And if an attacker can replace both a payout instruction and its digest, the partner has no trusted value to compare against.

The team encrypts account details before writing them to the database. Encryption makes the original bytes unreadable without the right key. The service uses a form of encryption that also detects changes, so it can reject a ciphertext copied from a different claim instead of returning someone else’s account number.

For payouts, the service signs the exact instruction bytes with a private key. The partner verifies the signature with a public key it already trusts. The instruction remains readable, and the partner still checks whether it has already processed that payout.

The team keeps hashing for a third job: checking an exported file against a digest obtained separately from a trusted release record. Three operations now answer three different questions instead of pretending to solve the same problem.

**Encryption protects readability, hashing produces a fingerprint of bytes, and digital signing lets a verifier check that exact bytes were signed by someone who controlled a trusted private key.**

## Choose the Property First

Start with what the attacker can do. A database reader, someone who can replace a downloaded file, and someone who can resend a valid payout request present different problems. A cryptographic operation is useful only if it addresses the problem you actually have.

```mermaid
flowchart TD
    N["Need to recover a secret?"]
    E["Authenticated encryption"]
    P["Must verification be separate from signing power?"]
    S["Digital signature"]
    M["Need message authentication with a trusted shared key?"]
    A["HMAC"]
    R["Have a trusted expected digest?"]
    H["Hash and compare"]
    T["Establish trust first"]
    N -->|Yes| E
    N -->|No| P
    P -->|Yes| S
    P -->|No| M
    M -->|Yes| A
    M -->|No| R
    R -->|Yes| H
    R -->|No| T
```
1. **Need to recover a secret?** If the service must read the original secret later, choose **Authenticated encryption**. If recovery is not the job, consider what the verifier needs.
2. **Authenticated encryption** makes the data unreadable and detects unauthorized changes. The party opening the data must have the secret key.
3. **Must verification be separate from signing power?** If yes, choose **Digital signature**. The verifier uses a trusted public key without gaining access to the private signing key.
4. **Need message authentication with a trusted shared key?** If all key holders are allowed to generate valid authentication codes, use **HMAC**. Otherwise, for a fixed file, ask **Have a trusted expected digest?**
5. **Have a trusted expected digest?** If yes, **Hash and compare** checks whether the bytes match the trusted reference. If no, **Establish trust first**: a digest supplied alongside the file by an untrusted sender is not independent evidence.

Authenticated encryption protects *confidentiality*—who can read the data—and *integrity*—whether unauthorized changes can pass verification. The claims service uses AES-GCM, a mode that encrypts the data and produces an authentication tag. It can also check *associated data*: bytes that are not encrypted but must match when the ciphertext is opened. A claim ID is a good candidate if it is already visible and the service obtains it from the authorized record it intended to read.

A digital signature separates signing from verification. The claims service uses Ed25519: the private key signs, and the partner’s copy of the public key verifies. Anyone with that public key can verify, but verification does not reveal the private key or hide the instruction. If both sides can hold the same secret and either side is allowed to generate valid messages, a *message authentication code* such as HMAC is another option. It is not a signature: anyone who can verify with the shared secret can also create a valid code.

A SHA-256 digest answers a narrower question: do these bytes match a reference digest I already trust? It is useful for an export because the recipient can compute the digest without a secret key. A human-chosen password is different. It comes from a much smaller set of plausible inputs, so an attacker can hash guesses and compare them against a stolen digest. Use a password encoder designed to make each guess costly, not the file-checking code in this lesson.

The diagram chooses one operation at a time. A real workflow can need more than one. The partner’s payout message can travel over an encrypted connection and still carry a signature that a downstream verifier checks after that connection ends.

**Key points**
- Use authenticated encryption when an authorized reader must recover sensitive data.
- Use a signature when verification must not grant signing power.
- Trust the public key or expected digest before trusting the result of a check.

## Implement the Three Operations

The examples use Java’s cryptographic APIs directly. In a Spring application, you can supply the key and verification dependencies through constructors. The account cipher creates a fresh operation object per call; it does not keep a mutable cipher in a singleton field.

```mermaid
flowchart LR
    A["Account bytes and claim ID"] --> C["Account cipher"]
    C --> D["Nonce and sealed bytes"]
    E["Export bytes"] --> F["Export digest"]
    F --> G["Match or mismatch"]
    P["Payout bytes"] --> S["Payout signature"]
    S --> V["Partner verification"]
```
1. **Account bytes and claim ID** go to **Account cipher**. The account bytes are encrypted, and the claim ID is included in the authentication check.
2. **Account cipher** returns **Nonce and sealed bytes**. The nonce is needed to open the ciphertext later; the sealed bytes contain the ciphertext and its tag.
3. **Export bytes** go to **Export digest**, which computes SHA-256 over the bytes as delivered, not over a parsed representation of the file.
4. **Export digest** produces **Match or mismatch** by comparing the computed digest with an expected value from an independent, trusted record.
5. **Payout bytes** go to **Payout signature**, which uses the sender’s private key to sign those bytes.
6. **Payout signature** supplies a signature for **Partner verification**. The partner checks it against the received bytes and a trusted public key.

### Encrypt Account Details With Record Context

A *nonce* is a value used once for a particular encryption key. This example generates a fresh 12-byte nonce for each seal operation and uses a 128-bit authentication tag. The nonce goes at the front of the stored value; it is not a secret. The enclosing database record should also carry a format version and the ID of the key that encrypted it. The class below handles the cryptographic bytes, not key selection or storage.

```java
package com.example.crypto;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Objects;
import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

public final class AccountCipher {
    private static final int NONCE_BYTES = 12;
    private static final int TAG_BITS = 128;
    private static final int TAG_BYTES = TAG_BITS / Byte.SIZE;

    private final SecretKey key;
    private final SecureRandom random;

    public AccountCipher(SecretKey key, SecureRandom random) {
        this.key = Objects.requireNonNull(key);
        this.random = Objects.requireNonNull(random);
    }

    public byte[] seal(String claimId, byte[] accountBytes)
            throws GeneralSecurityException {
        byte[] nonce = new byte[NONCE_BYTES];
        random.nextBytes(nonce);

        Cipher cipher = newCipher(Cipher.ENCRYPT_MODE, claimId, nonce);
        byte[] sealed = cipher.doFinal(accountBytes);
        return ByteBuffer.allocate(NONCE_BYTES + sealed.length)
                .put(nonce)
                .put(sealed)
                .array();
    }

    public byte[] open(String claimId, byte[] stored)
            throws GeneralSecurityException {
        if (stored.length < NONCE_BYTES + TAG_BYTES) {
            throw new GeneralSecurityException("Invalid account ciphertext");
        }

        ByteBuffer input = ByteBuffer.wrap(stored);
        byte[] nonce = new byte[NONCE_BYTES];
        input.get(nonce);

        Cipher cipher = newCipher(Cipher.DECRYPT_MODE, claimId, nonce);
        return cipher.doFinal(stored, NONCE_BYTES, input.remaining());
    }

    private Cipher newCipher(int mode, String claimId, byte[] nonce)
            throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(mode, key, new GCMParameterSpec(TAG_BITS, nonce));
        cipher.updateAAD(claimId.getBytes(StandardCharsets.UTF_8));
        return cipher;
    }
}
```

`javax.crypto` is part of Java SE, not a legacy Jakarta EE package. `updateAAD` adds the claim ID as associated data. Use a stable, canonical claim ID here. On read, take it from the authorized record identity, not from an attacker-controlled field supplied with the ciphertext. If a ciphertext sealed for claim `CLM-1842` is opened as `CLM-9517` with the same key, tag verification fails. If claim IDs are unique only within a tenant, bind both tenant and claim using an unambiguous encoding.

### Compare an Export With a Trusted Reference

The expected digest might come from an authenticated release catalog. The file itself might come from a less trusted download location. If both values come from the same untrusted response, a successful comparison proves only that they agree.

```java
package com.example.crypto;

import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

public final class ExportDigest {
    public boolean matches(byte[] fileBytes, String trustedSha256Hex)
            throws NoSuchAlgorithmException {
        byte[] expected = HexFormat.of().parseHex(trustedSha256Hex);
        if (expected.length != 32) {
            throw new IllegalArgumentException("Expected a SHA-256 digest");
        }

        byte[] actual = MessageDigest.getInstance("SHA-256").digest(fileBytes);
        return MessageDigest.isEqual(expected, actual);
    }
}
```

A mismatch does not tell you whether the file is corrupt, the catalog points to another release, or someone replaced the bytes. In all three cases, stop before importing the file. The array-based version is for small exports. For a large file, feed bounded chunks to `MessageDigest.update` and call `digest` after the last chunk instead of loading the whole file into memory.

### Sign the Exact Payout Bytes

Give the signer a private key and the verifier only a public key. A *key ID* is a label used to select a key, not proof of who owns it. The partner should resolve it within a trusted set of keys for this sender. The message must not be allowed to supply its own verification key.

```java
package com.example.crypto;

import java.security.GeneralSecurityException;
import java.security.PrivateKey;
import java.security.Signature;
import java.util.Objects;

public final class PayoutSigner {
    private final PrivateKey privateKey;

    public PayoutSigner(PrivateKey privateKey) {
        this.privateKey = Objects.requireNonNull(privateKey);
    }

    public byte[] sign(byte[] instruction) throws GeneralSecurityException {
        Signature signature = Signature.getInstance("Ed25519");
        signature.initSign(privateKey);
        signature.update(instruction);
        return signature.sign();
    }
}
```

```java
package com.example.crypto;

import java.security.GeneralSecurityException;
import java.security.PublicKey;
import java.security.Signature;
import java.util.Objects;

public final class PayoutVerifier {
    private final PublicKey publicKey;

    public PayoutVerifier(PublicKey publicKey) {
        this.publicKey = Objects.requireNonNull(publicKey);
    }

    public boolean verifies(byte[] instruction, byte[] receivedSignature)
            throws GeneralSecurityException {
        Signature signature = Signature.getInstance("Ed25519");
        signature.initVerify(publicKey);
        signature.update(instruction);
        return signature.verify(receivedSignature);
    }
}
```

Agree on the bytes before integrating. If you sign a JSON body, verify the body bytes defined by the protocol, not JSON parsed and serialized again. Whitespace, property ordering, and numeric formatting can change the bytes without changing the values a parser returns. If recipient, currency, or payout ID is relevant to acceptance, put it inside the signed message. A valid signature over the amount alone says nothing about an unsigned destination account.

**Key points**
- Persist the nonce with the ciphertext and bind the authorized record identity as associated data.
- Hash the actual file bytes and compare them against a separately trusted reference.
- Verify exact message bytes with a public key selected from a trusted set.

## Under the Hood

Java’s Cryptography Architecture separates the application-facing API from the implementation of an algorithm. A *provider* supplies implementations. Your code asks for `Cipher`, `MessageDigest`, or `Signature`; Java resolves an implementation from the configured providers. The provider performs the cryptographic work. Spring need not intercept any of these calls.

At startup, the claims service can construct an `AccountCipher` for the active encryption key and a `PayoutSigner` for its active private signing key. The payments partner can construct a `PayoutVerifier` for each trusted claims-service public key it accepts. These objects hold dependencies, not in-progress cryptographic operations. Each application should fail startup or withhold readiness if it cannot load a required key.

At run time, each call gets an operation object with its own state. The following sequence shows the successful account round trip. The second service call can happen on a different request thread, long after the first finishes.

```mermaid
sequenceDiagram
    participant S as Service
    participant A as AccountCipher
    participant C as Cipher
    participant P as Provider
    participant D as Database
    S->>A: Seal account bytes
    A->>C: Get AES GCM cipher
    A->>C: Init with key and nonce
    C->>P: Initialize encryption state
    A->>C: Add claim ID as AAD
    A->>C: Finish with account bytes
    C->>P: Encrypt and compute tag
    P-->>C: Ciphertext and tag
    C-->>A: Sealed bytes
    A-->>S: Nonce and sealed bytes
    S->>D: Save with key ID
    S->>D: Load authorized claim
    D-->>S: Key ID and stored bytes
    S->>A: Open for claim ID
    A->>C: Init fresh decrypt cipher
    C->>P: Initialize decryption state
    A->>C: Add claim ID as AAD
    A->>C: Finish with sealed bytes
    C->>P: Check tag and decrypt
    P-->>C: Verified account bytes
    C-->>A: Verified account bytes
    A-->>S: Return account bytes
```
1. **Service** calls **AccountCipher** with the account bytes. **AccountCipher** generates a new nonce and asks **Cipher** for `AES/GCM/NoPadding`.
2. **AccountCipher** initializes **Cipher** with the key and nonce. **Cipher** passes those parameters to the **Provider**, which sets up encryption state for this operation.
3. **AccountCipher** adds the claim ID as associated data, or AAD, before passing the account bytes to **Cipher.doFinal**. **Cipher** delegates to the **Provider**, which encrypts the bytes and computes a tag that also covers the AAD.
4. **Provider** returns ciphertext and tag through **Cipher**. **AccountCipher** prefixes the nonce and returns the resulting bytes to **Service**, which saves them with the key ID in **Database**.
5. Later, **Service** loads the authorized claim from **Database**. The stored key ID tells **Service** which configured key to use. It calls the corresponding **AccountCipher** with the stored bytes and the intended claim ID.
6. **AccountCipher** extracts the nonce and initializes a fresh **Cipher** in decrypt mode. The **Provider** sets up decryption state. **AccountCipher** adds the claim ID as AAD again and passes the sealed bytes to **Cipher.doFinal**.
7. **Cipher** delegates to the **Provider**, which checks the tag as part of opening the message. On success, verified account bytes return through **Cipher** and **AccountCipher** to **Service**. On failure, `doFinal` throws; there is no successful return of account bytes.

`Cipher.getInstance` identifies the requested transformation. Initialization supplies the information needed to use a provider implementation: operation mode, key, and GCM parameters. The `Cipher` API delegates through a provider implementation of `CipherSpi`. The provider’s state includes the data needed to encrypt or decrypt bytes and compute or verify the authentication tag. That state belongs to this call, not to the database record or the application singleton.

The output of encryption is larger than the input. In this record format, the nonce contributes 12 bytes and the tag contributes 16 bytes before database metadata or any text encoding. On decrypt, `ByteBuffer` reads the nonce from the front of the stored array. The offset and remaining length let `doFinal` consume the ciphertext and tag directly from that same array. `ByteBuffer` does not interpret the tag or decide whether the bytes are authentic.

When the GCM tag does not match, the Java API reports `AEADBadTagException`. A wrong key, a changed nonce, altered ciphertext, or a different claim ID can all cause the check to fail. The exception does not tell you which one happened. Keep the application rule simple: give no account bytes to the caller unless the complete operation succeeds. Do not switch to a streaming design that releases plaintext to business code before authentication completes.

The other two operations follow the same separation between API and provider, but keep different state. `MessageDigest` delegates through `MessageDigestSpi`. Calling `update` adds bytes to the current digest computation; calling `digest` finalizes it and resets the digest object. SHA-256 can process a large export incrementally because it retains digest state and partial input, not the entire file. The comparison happens afterward and is application code, not part of SHA-256.

`Signature` delegates through `SignatureSpi`. `initSign` sets signing mode with a private key; `initVerify` sets verification mode with a public key. In both cases, `update` supplies the message bytes. `sign` returns signature bytes, and `verify` checks a received signature against the supplied message and key. The verifier does not recover a hidden message from the signature. Do not hash the payout with `ExportDigest` first: the protocol here uses Ed25519 over the instruction bytes, and hashing those bytes separately would change what is signed.

The JCA calls shown are synchronous: the caller waits for a result or an exception, and the calls do not themselves enqueue a Spring task. How the cryptographic work is executed is up to the provider. A provider backed by an external device, or a separate signing service, can introduce device contention or network latency.

### See It Yourself

Set breakpoints at `Cipher.init`, `Cipher.updateAAD`, and `Cipher.doFinal`, or step into those calls from `AccountCipher`. Use a test key and dummy data. `Cipher.getProvider().getName()` after initialization shows which provider was selected for the operation you are observing.

Seal dummy account bytes with `CLM-1842`, open them with the same ID, then repeat with `CLM-9517`. The second open reaches `doFinal` and fails the tag check. Next, sign a dummy payout, change one byte of the instruction, and verify it using the original signature. That check must not accept the altered instruction. Watch outcomes and provider names, not key material or plaintext in application logs.

**Key points**
- Startup constructs key holders; run time initializes mutable cryptographic operations.
- GCM checks the ciphertext and associated data before the application accepts plaintext.
- The caller waits for the cryptographic result; a device or remote service can add latency.

## Design for Load and Failure

A nonce failure is not like a dropped request. Reusing a nonce with the same AES-GCM key can expose relationships between plaintexts and undermine authentication. Repetition can happen across processes: every pod that encrypts with the same key shares the same nonce-use budget, even if each pod has its own random generator.

The following is the wrong way to initialize an encryption operation. It uses the same nonce on every call. `AccountCipher.seal` shows the right alternative for this example: obtain fresh random bytes for each operation and store those bytes with the ciphertext.

```java
package com.example.crypto;

import java.security.GeneralSecurityException;
import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

public final class FixedNonceCipher {
    public byte[] seal(SecretKey key, byte[] accountBytes)
            throws GeneralSecurityException {
        byte[] nonce = new byte[12]; // Wrong: every call reuses zero.
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(128, nonce));
        return cipher.doFinal(accountBytes);
    }
}
```

Random nonces make collisions unlikely, not impossible. Set a per-key usage limit based on the nonce construction, the requirements of your cryptographic policy, and aggregate write volume. If you choose a counter-based construction instead, uniqueness must survive restarts and deployments across every writer sharing the key. An in-memory counter that each pod starts at zero does not provide that guarantee.

```mermaid
flowchart TD
    A["Receive protected record"]
    B["Known format and key ID?"]
    C["Reject record"]
    D["Key available?"]
    U["Report key-access failure"]
    E["Tag valid for context?"]
    F["Return plaintext"]
    A --> B
    B -->|No| C
    B -->|Yes| D
    D -->|No| U
    D -->|Yes| E
    E -->|No| C
    E -->|Yes| F
```
1. **Receive protected record** starts the read path with bounded ciphertext and metadata from the selected record.
2. **Known format and key ID?** validates the record against supported formats and the configured key set. An unsupported format or unknown key ID goes to **Reject record**; a recognized pair moves to **Key available?**
3. **Key available?** checks whether the approved key can be used. If it cannot, **Report key-access failure** and distinguish transient unavailability from a permanent failure, such as a deleted key. If it can, continue to **Tag valid for context?**
4. **Tag valid for context?** checks the record with the configured key and expected associated data. Failure goes to **Reject record**. Success goes to **Return plaintext**, where the service can use the bytes for the authorized request.
5. **Reject record** and **Report key-access failure** both stop processing without returning plaintext. Retry only transient key-access failures within the request budget. Neither path tries arbitrary keys or weaker algorithms.

Plan rotation before storing the first encrypted row. Rotation means introducing a new key while deciding how long old keys remain usable. New writes use the active key; reads select the recorded key ID. If you re-encrypt old rows in a background job, update the ciphertext and key ID together, and make the update conditional on the row version so the job cannot overwrite a concurrent edit. Confirm that backups requiring the old key have expired or remain recoverable before retiring it.

Treat key metadata as input, not instructions to fetch from an arbitrary address or accept an arbitrary algorithm. Select the supported format and allowed key locally. For signatures, coordinate the partner’s key rollout: distribute the new public key before signing with the new private key, and retain the old public key for as long as policy requires verification of older messages. If a private key is compromised, follow a separate revocation process; ordinary rotation does not tell you which existing signatures can still be trusted.

Encryption adds another cost if you need database queries over the protected field. Under correct nonce use, each encryption under a given key uses a different nonce. Because the nonce is stored with the ciphertext, encrypting the same account number does not give you a stable stored value for an equality search. A plain account-number hash is not a safe substitute: someone with the table can test guesses. If the workflow can look up claims by an existing claim ID, keep the account number out of the search design rather than introducing another index that leaks information.

Size limits matter before verification or decryption. Reject a declared size above the limit early, and enforce the limit while reading regardless of the declared size. Stop when the limit is exceeded rather than buffering the rest or attempting signature verification. Keep request work bounded when a remote signing or key service slows down: use a deadline and limit concurrent calls so a key outage does not fill every request thread or exhaust connections. Retry only transient failures within that budget. Retrying a bad signature or a failed tag with the same inputs creates work without making the result more trustworthy.

Measure failures by stage: unknown key ID, key unavailable, invalid signature, bad tag, or duplicate payout. Use low-cardinality metric labels, such as the operation and failure type, rather than a label per claim. Keep external errors generic enough that a caller cannot use them to inspect key configuration. Never put account data, full payout bodies, or key bytes into logs to explain a failure.

**Key points**
- Apply nonce limits per key across all writers, not per process.
- Rotate by key ID and keep old data and backups recoverable for the required period.
- Bound input size and key-service concurrency; do not retry cryptographic rejection.

## What Encryption, Hashing and Signing Are NOT

```mermaid
flowchart LR
    E["Encrypted record"] --> A["Still authorize the read"]
    H["Matching digest"] --> T["Still trust the reference"]
    S["Valid signature"] --> R["Still reject duplicate payouts"]
```
1. **Encrypted record** leads to **Still authorize the read** because the service with the decryption key can return the data to the wrong caller if it skips access checks.
2. **Matching digest** leads to **Still trust the reference** because an attacker who chooses both the file and the digest can make them match.
3. **Valid signature** leads to **Still reject duplicate payouts** because sending an unchanged signed instruction a second time does not invalidate its signature.

### Encryption Is Not Authorization

Authorization decides whether the authenticated caller may perform an operation on a particular resource. Encryption at rest cannot make that decision. If a support endpoint opens any account record a signed-in user names, the service itself converts a reference to another claim into readable account data. Check permission against the intended claim before decrypting it. Transport encryption is separate too: it protects data while it crosses a connection, not what your application stores or logs after receiving it.

### A Hash Is Not Proof of Origin

An unauthenticated digest has no sender identity. Computing the same SHA-256 value establishes agreement with a reference, not whether the reference came from the release team. Move the expected value to a trusted record or authenticate the release manifest. Also avoid treating a digest as anonymization: when the possible inputs are easy to guess, an observer can compute candidate digests and look for matches.

### A Signature Is Not Permission to Act

A valid signature shows that the signed bytes pass verification with the selected public key. It does not prove the sender is authorized to pay that recipient, that the instruction is new, or that it meets the partner’s policy. An attacker who captures a valid request can resend it. Include a stable payout ID and, if the protocol defines one, an expiry in the signed bytes. Then check both in the receiver’s workflow. If two copies arrive at once, a prior read for the payout ID is not enough; the receiver needs a durable uniqueness guarantee at the point where it accepts the work.

**Key points**
- Check access before decrypting a protected record for a caller.
- A digest is only as trustworthy as its reference.
- A valid signature is one input to a decision, not permission to execute it.

## Putting It All Together

Keep the three checks at the places where they matter. The claims service authorizes a read before opening account data. The import job verifies an export before parsing and applying it. The payments partner verifies a bounded request before accepting it as a payout instruction, then applies business rules and records acceptance so the same payout cannot be accepted twice.

```mermaid
flowchart LR
    I["Bound payout input"] --> V["Verify exact bytes"]
    V -->|Fails| X["Reject request"]
    V -->|Passes| P["Check payout policy"]
    P -->|Fails| X
    P -->|Passes| D["Record payout ID for partner"]
    D -->|Already recorded| M["Compare instruction digests"]
    M -->|Match| R["Return duplicate outcome"]
    M -->|Differ| C["Return conflict"]
    D -->|New| Q["Record work for delivery"]
```
1. **Bound payout input** caps the accepted body size and selects the sender’s key from the trusted configuration before **Verify exact bytes** runs.
2. **Verify exact bytes** checks the received signature against those bytes. Failure goes to **Reject request** without creating a payout. Success moves to **Check payout policy**.
3. **Check payout policy** reads the verified instruction and checks the sender’s permission, intended recipient, and applicable expiry. Failure goes to **Reject request**. Success moves to **Record payout ID for partner**.
4. **Record payout ID for partner** lets the database arbitrate competing requests using the partner ID and payout ID together. If the pair is already recorded, compare the digest of the verified instruction with the stored digest. Return a duplicate outcome on a match and a conflict otherwise. Neither outcome creates new work.
5. If the ID is new, **Record work for delivery** in the same database transaction as acceptance. The outbound worker can then retry delivery without losing the accepted payout if the receiver crashes after the database commit.

Here is the database boundary for the two steps at the end of the diagram. A transactional outbox is a table of work to send later; its row is written in the same transaction as the business decision that created it.

```sql
CREATE TABLE accepted_payout (
    partner_id text NOT NULL,
    payout_id text NOT NULL,
    instruction_digest bytea NOT NULL,
    PRIMARY KEY (partner_id, payout_id)
);

CREATE TABLE payout_outbox (
    partner_id text NOT NULL,
    payout_id text NOT NULL,
    instruction bytea NOT NULL,
    PRIMARY KEY (partner_id, payout_id),
    FOREIGN KEY (partner_id, payout_id)
        REFERENCES accepted_payout (partner_id, payout_id)
);
```

Insert the acceptance row using `INSERT ... ON CONFLICT DO NOTHING RETURNING payout_id`. Only the transaction that inserts a new row adds the outbox entry. If no row was inserted, read the accepted record and compare its digest with the digest of the verified retry. Use the exact instruction bytes for that digest and specify that retries reuse those bytes. If the database transaction fails, neither acceptance nor its outbox entry should remain. An outbox prevents lost work at that boundary; it does not promise exactly-once delivery to a downstream system. That system still needs to recognize repeated delivery of the same payout ID.

Before shipping, test the boundaries rather than just one successful round trip. Open an encrypted account record under a different claim ID. Replace an export while leaving its trusted digest unchanged. Alter a signed currency or use an untrusted verification key. Submit the same valid payout twice concurrently and check that only one outbox row exists. Remove access to a configured key and confirm that the service fails without switching to a fallback that exposes data or accepts an unverified message.

**Key points**
- Place confidentiality, integrity, authenticity, and business checks at the boundaries where each is needed.
- Record payout acceptance and delivery work atomically; make repeated delivery safe separately.
- Test altered data, unavailable keys, and concurrent duplicates before relying on the design in production.
