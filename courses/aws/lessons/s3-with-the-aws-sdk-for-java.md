# S3 with the AWS SDK for Java

At 9 a.m., a Java service receives a 40 MiB invoice export. It saves the file to `/tmp` and returns a download link. At 9:05, a different server handles the download. The link is valid, but the file is on the first server. Restarting that server can lose the file altogether.

The team moves the exports to Amazon Simple Storage Service (S3). S3 stores an *object*: a sequence of bytes with metadata such as its content type. A *bucket* is a named container for objects, and a *key* is an object's name within that bucket. Every server can now retrieve the same export by bucket and key.

The first implementation still reads every export into a `byte[]`. That works when one customer downloads a file. When 30 customers download 40 MiB each at the same time, the arrays alone hold about 1.17 GiB. Moving the bytes out of `/tmp` solved the storage problem, not the memory problem.

The revised service uploads from a file with a known size, streams downloads, and gives browsers short-lived links when the Java service doesn't need to inspect the bytes. It also records which upload succeeded, so a lost response doesn't turn into a second, conflicting export.

**Amazon S3 is a remote object store that lets applications write and retrieve bytes and metadata by bucket and key without depending on any application server's filesystem.**

## Choose What an Object Represents

Start with the download question: *Which exact export should this customer receive?* In the example, each export has an application-generated ID and one key, such as `exports/tenant-42/550e8400-e29b-41d4-a716-446655440000.csv`. The application looks up the export by ID and checks who owns it before it touches S3. It doesn't let a caller supply a bucket and key.

The `exports/tenant-42/` part is a *prefix*, the beginning of the key. Slashes make keys easier to read and let you list a subset of objects, but S3 doesn't require you to create a directory before uploading. A prefix isn't a security boundary by itself. An authorization policy can restrict access to matching keys; the slash does no enforcing.

```mermaid
flowchart LR
    A["Export ID"] --> B["Export record"]
    B --> C["Ownership check"]
    C -->|Allowed| D["Bucket and key"]
    C -->|Denied| E["No S3 request"]
    D --> F["CSV object"]
```
1. **Export ID** identifies an application record, not an arbitrary S3 location.
2. **Export record** provides the owner and the stored object identity.
3. **Ownership check** compares the caller with that owner. If denied, **No S3 request** means the application stops before reading or signing anything.
4. If allowed, **Bucket and key** identify the stored **CSV object**, which the application can retrieve or let the browser retrieve.

Use an ordinary S3 *general purpose bucket* for this design. A successful write to that bucket is immediately visible to reads and listings, including after an overwrite. That consistency guarantee doesn't extend to your database. A successful S3 write followed by a failed database update leaves an object without a published export record. The two operations need an explicit recovery plan.

An export normally should not replace another export. Generate a key once, store it with the export record, and use the same key on retries. Send the HTTP condition `If-None-Match: *` when writing: it tells S3 to accept the write only if there is no current object at that key. A failed condition returns HTTP `412 Precondition Failed`. If an earlier attempt timed out, `412` tells you that an object exists, not that it contains the bytes you intended.

This is a good fit for files written as a whole and read back later. It isn't a good fit for an application that needs to edit a few bytes in place or commit the file and a database row in one transaction. Those requirements should change the storage design, not just the client code.

**Key points**
- Authorize an application record before resolving its bucket and key.
- A prefix supports grouping; only an explicit policy restricts access.
- S3 consistency makes successful writes visible, not atomic with database updates.
- Use a stable key and a conditional write when an export must not overwrite another object.

## Build the Java Storage Boundary

Use the AWS SDK for Java v2 module `software.amazon.awssdk:s3`. In a Maven build, import `software.amazon.awssdk:bom` at the AWS SDK v2 release your project has approved, then omit the version on the `s3` dependency. A *bill of materials*, or BOM, keeps the versions of the SDK modules aligned. The example uses Spring Boot to own the SDK objects and pass them into the storage class through its constructor.

The bucket's *Region* is the AWS geographic area where the bucket lives. Configure it explicitly so the client and the link signer use the same Region. Replace the example bucket with a private bucket you provisioned. The configuration contains no access keys.

```yaml
app:
  storage:
    bucket: invoice-exports-example
    region: ap-south-1
```

*Credentials* identify the AWS principal making a request and provide the material used to sign it. The SDK's default credentials provider chain checks a defined set of sources, including environment variables, shared AWS profiles, and credentials supplied to a workload by AWS. Prefer a short-lived role session for the deployed service rather than access keys in `application.yml`. A *role session* is a temporary AWS identity with a defined set of permissions.

```java
package com.example.storage;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.presigner.S3Presigner;

@Configuration(proxyBeanMethods = false)
public class S3Configuration {

    @Bean(destroyMethod = "close")
    S3Client s3Client(@Value("${app.storage.region}") String region) {
        return S3Client.builder()
                .region(Region.of(region))
                .build();
    }

    @Bean(destroyMethod = "close")
    S3Presigner s3Presigner(@Value("${app.storage.region}") String region) {
        return S3Presigner.builder()
                .region(Region.of(region))
                .build();
    }
}
```

`S3Client` is the SDK's synchronous S3 client: a caller waits for the operation rather than receiving a future. Reuse the client. It is thread-safe, and its HTTP transport can reuse connections between requests. Building one per export makes connection reuse harder and creates resources you have to close. `S3Presigner` creates a signed request that another party, such as a browser, can send. Reuse it too, and close both beans at application shutdown.

```java
package com.example.storage;

import java.io.IOException;
import java.io.OutputStream;
import java.net.URL;
import java.nio.file.Path;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.GetObjectRequest;
import software.amazon.awssdk.services.s3.model.PutObjectRequest;
import software.amazon.awssdk.services.s3.model.PutObjectResponse;
import software.amazon.awssdk.services.s3.presigner.S3Presigner;
import software.amazon.awssdk.services.s3.presigner.model.GetObjectPresignRequest;

@Service
public class InvoiceObjectStore {

    private final S3Client client;
    private final S3Presigner presigner;
    private final String bucket;

    public InvoiceObjectStore(
            S3Client client,
            S3Presigner presigner,
            @Value("${app.storage.bucket}") String bucket) {
        this.client = client;
        this.presigner = presigner;
        this.bucket = bucket;
    }

    public PutObjectResponse uploadCsv(String key, Path csv) {
        var request = PutObjectRequest.builder()
                .bucket(bucket)
                .key(key)
                .contentType("text/csv")
                .ifNoneMatch("*") // Do not overwrite an existing export.
                .build();
        return client.putObject(request, RequestBody.fromFile(csv));
    }

    public long copyTo(String key, OutputStream destination) throws IOException {
        var request = GetObjectRequest.builder().bucket(bucket).key(key).build();
        try (var source = client.getObject(request)) {
            try {
                return source.transferTo(destination); // Copy without a whole-object array.
            } catch (IOException | RuntimeException failure) {
                source.abort(); // Stop reading if the downstream copy fails.
                throw failure;
            }
        }
    }

    public URL createDownloadUrl(String key) {
        var object = GetObjectRequest.builder().bucket(bucket).key(key).build();
        var request = GetObjectPresignRequest.builder()
                .signatureDuration(Duration.ofMinutes(5))
                .getObjectRequest(object)
                .build();
        return presigner.presignGetObject(request).url();
    }
}
```

Call `uploadCsv` with a completed, stable file. `RequestBody.fromFile` supplies a known length and lets the SDK reopen the file if it retries the request. Don't change or delete it until the call finishes. If your generator lives in the same process, write to a temporary file, close the writer, upload the file, and clean it up. You trade some disk space and an extra read for predictable heap use and a body you can send again.

`copyTo` owns the S3 response stream, not the destination. For a web response, the caller or web framework owns the output stream. When the browser disconnects and a write throws, `abort()` stops the upstream read. That's different from just closing a partially consumed stream: some HTTP transports drain the remaining body on close to make the connection reusable. Abort can sacrifice the connection, which is usually cheaper than fetching hundreds of megabytes nobody will receive.

A *presigned URL* carries an AWS signature in its query parameters. The application creates the URL, but the browser makes the `GET` to S3. Use this path when the application doesn't need to transform or inspect the response. The URL is usable by whoever holds it while it remains valid; five minutes is an upper bound if the signing session expires sooner. Don't log the query string or send the URL before checking export ownership.

```mermaid
flowchart LR
    A["Completed CSV file"] --> B["InvoiceObjectStore"]
    B -->|Upload| C["S3Client"]
    C --> D["S3 bucket"]
    B -->|Sign download| E["S3Presigner"]
    E -->|Return signed URL| B
    B -->|Application returns signed URL| F["Browser"]
    F -->|GET| D
    D -->|CSV bytes| F
```
1. **Completed CSV file** gives **InvoiceObjectStore** a stable source with a known length.
2. On upload, **InvoiceObjectStore** uses **S3Client**, which sends the conditional write to **S3 bucket**.
3. On the signed-download path, **InvoiceObjectStore** uses **S3Presigner** to create a URL. The application returns it to **Browser** without fetching the CSV.
4. **Browser** sends `GET` to **S3 bucket**, which checks the signed request and returns the CSV bytes directly if allowed.

**Key points**
- Reuse one synchronous client and one presigner for this bucket configuration.
- A stable file supplies a known length and can be reopened for a retry.
- Close an owned response stream and abort when a downstream copy fails.
- Treat a presigned URL as a short-lived secret and authorize before you issue it.

## Under the Hood

Follow the line `client.putObject(request, RequestBody.fromFile(csv))`. It joins two different inputs: the modeled `PutObjectRequest` names the target, metadata, and write condition; the `RequestBody` describes how to obtain the bytes and how many there are. The distinction matters because the request can stay the same while the SDK opens a fresh file stream for another attempt.

At Spring startup, the bean methods build the `S3Client` and `S3Presigner`. Both retain the configured Region. The client also has a synchronous HTTP transport, the component that sends requests over the network. Building a client does not open the bucket or demonstrate that the role has access. A working Spring context doesn't prove that an upload will work. Credential sources and network paths can fail when the first request needs them.

```mermaid
sequenceDiagram
    participant App as App
    participant SDK as SDK
    participant Auth as Credentials
    participant Wire as HTTP
    participant Store as S3
    App->>SDK: putObject with file body
    Note over SDK,Auth: Before signing, the SDK resolves the endpoint, prepares the HTTP request, and obtains credentials.
    SDK->>SDK: Sign the prepared request with the resolved credentials
    SDK->>Wire: Send signed request and body
    Wire->>Store: HTTPS PUT
    Store->>Store: Check access and write condition
    Store-->>Wire: Success or error response
    Wire-->>SDK: Return HTTP response
    SDK-->>App: Return result or throw
```
1. **App** calls **SDK** with a `PutObjectRequest` and a file-backed `RequestBody`. The SDK now has both the object identity and a source for the payload.
2. Before signing, **SDK** resolves the endpoint, prepares the HTTP request, and obtains an AWS identity from the configured credentials provider. Here the default provider chain supplies that identity; the selected provider can reuse or refresh cached session credentials. The Region and bucket influence the endpoint, the key identifies the object, and the write condition becomes an HTTP header.
3. **SDK** signs the prepared request with the resolved credentials so AWS can authenticate it and detect changes to the signed parts.
4. **SDK** passes the signed request and body to **HTTP**, which sends the `PUT` over an existing or newly opened HTTPS connection to **S3**.
5. **S3** checks access and the write condition. If permitted and the condition holds, S3 stores the object and replies with success. Otherwise, it returns an error; for example, an existing current object makes the condition fail.
6. **HTTP** returns the response to **SDK**. On success, **SDK** converts it into `PutObjectResponse` and returns to **App**. On failure, **SDK** may retry an eligible failure before it throws. The diagram shows one attempt that reaches S3.

On each request, the SDK uses the S3 endpoint rules to produce a destination. For an ordinary bucket with a compatible name, a common form puts the bucket in the hostname, such as `invoice-exports-example.s3.ap-south-1.amazonaws.com`, and the encoded key in the path. Pass the raw key to the request builder. Encoding it first can make the SDK encode it again and address a different object.

The default credentials chain is an ordered set of `AwsCredentialsProvider` implementations. `DefaultCredentialsProvider` manages that chain; the call that asks for a usable identity is `resolveCredentials()`. On a developer machine a shared profile may supply the identity. On a deployed workload a provider may fetch temporary credentials from the environment AWS makes available to that workload. That can put a credential lookup on the critical path of a cold request. It also explains why valid local credentials aren't proof that the deployed role is configured correctly.

The signing scheme used for this regional request is *AWS Signature Version 4*, or SigV4. It derives a signature from a standardized representation of the request and the signing credentials. The HTTP method, path, query, and selected headers matter; the representation also accounts for the payload according to the signing mode. The resulting authorization data includes a scope tied to the date, Region, and service. For temporary credentials the request also carries a security token. HTTPS protects traffic on the wire; signing is what lets S3 authenticate the AWS identity and verify the signed request.

For the synchronous call, the application thread waits for the result. Faster virtual-thread scheduling does not increase the available HTTP connections, network bandwidth, or S3 request budget. The file is read as the transport consumes the body, rather than being copied into one export-sized array. A retry is a fresh attempt, not a continuation from a byte offset. The SDK needs to be able to read the body again, which is why the stable local file matters.

A successful `PUT` yields a `PutObjectResponse`. It can include an *entity tag*, or ETag, which S3 returns as an object validator. Treat it as an opaque value. It is not a universal MD5 checksum of the file; multipart uploads are one reason not to make that assumption. If S3 returns a service error, the SDK exposes it as an `S3Exception` with a status code and, when available, AWS error details. A failure before the SDK receives a response can instead be an `SdkClientException`. Neither an I/O exception nor a missing success response proves that nothing was written.

The two download paths diverge before the body moves. `S3Client.getObject(request)` returns a `ResponseInputStream<GetObjectResponse>` so the caller can consume the body progressively. The transport connection is occupied until the body is consumed, closed, or aborted. In contrast, `S3Presigner.presignGetObject` puts authorization data and the expiry in the URL. It doesn't ask S3 to verify the object or grant access at link creation time. Any credential lookup needed for signing is separate from an S3 `GET`; the actual permission check occurs when the browser sends the signed request.

### See It Yourself

Set a breakpoint on the `client.putObject` line and another in `DefaultCredentialsProvider.resolveCredentials()`. With the example's default provider configuration, step into the first upload and inspect which provider resolves the application's identity. Then inspect the returned `PutObjectResponse` to see which metadata S3 actually sent. Use a test export and avoid recording credentials or signed URLs in logs or debugger captures.

From a shell using the same role, or another identity with explicit permission, check the resulting object. `head-object` fetches metadata without downloading the body. Change the values to match a real test upload:

```bash
aws s3api head-object \
  --bucket invoice-exports-example \
  --key exports/tenant-42/550e8400-e29b-41d4-a716-446655440000.csv \
  --region ap-south-1 \
  --query '{Bytes:ContentLength,Type:ContentType,Tag:ETag}'
```

Check that `Bytes` matches the local file size and `Type` matches `text/csv`. Run the conditional upload again with the same key in a test bucket. The wire-level outcome to look for is status `412`, surfaced through `S3Exception.statusCode()`, not a silently replaced object. To see the other path, request a presigned link without opening it, then watch the browser's network panel while opening it. The browser makes the S3 `GET`; your application only issued the link.

**Key points**
- Client construction configures the SDK; credential resolution and S3 access happen when an operation needs them.
- A synchronous call waits for HTTP, and retries need a body they can read again.
- A streamed download keeps an upstream connection occupied while the body is in use.
- Presigning prepares a request locally; S3 checks access when that request arrives.

## Handle Load and Ambiguous Failures

The easiest download to write is often the most expensive under load. `ResponseBytes` is the SDK's in-memory representation of a response body. The following code consumes the full object before it can send any bytes to the caller. Calling `asByteArray()` also makes a copy.

```java
package com.example.storage;

import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.GetObjectRequest;

public class BufferedInvoiceDownload {

    private final S3Client client;

    public BufferedInvoiceDownload(S3Client client) {
        this.client = client;
    }

    public byte[] read(String bucket, String key) {
        var request = GetObjectRequest.builder().bucket(bucket).key(key).build();
        return client.getObjectAsBytes(request)
                .asByteArray(); // Buffers the full object and copies it.
    }
}
```

The `copyTo` method is the bounded-memory alternative when the service must deliver the bytes itself. Use `createDownloadUrl` when it doesn't. Streaming changes the constraint from heap size to time, connections, and bandwidth. A slow customer can hold an upstream stream for much longer than a fast one. Put a limit on concurrent proxy downloads, and reject or defer new work before every HTTP connection is occupied. Use separate limits for large downloads and latency-sensitive operations if one can starve the other.

An HTTP connection pool is a set of connections a client can reuse. Callers may wait to acquire a connection when all are busy. Cap that wait as well as the operation's total duration. These example settings belong on the existing `S3Client` builder, before `build()`. Choose values based on measured file sizes and throughput, not just the latency of a metadata request.

```java
package com.example.storage;

import java.time.Duration;
import software.amazon.awssdk.core.client.config.ClientOverrideConfiguration;

public final class S3CallBudgets {

    private S3CallBudgets() {
    }

    public static ClientOverrideConfiguration example() {
        return ClientOverrideConfiguration.builder()
                .apiCallAttemptTimeout(Duration.ofSeconds(45))
                .apiCallTimeout(Duration.ofMinutes(2)) // Includes retry attempts.
                .build();
    }
}
```

Pass `S3CallBudgets.example()` to `S3Client.builder().overrideConfiguration(...)` if those budgets fit the upload workload. The attempt timeout bounds one SDK request attempt; the call timeout covers the overall operation and retries. The HTTP transport has its own timeouts, including a connection acquisition timeout on pooled transports that expose one. Also give the downstream web response a deadline: `getObject` hands the stream to your code, and the SDK call timeout is not a deadline for the subsequent `transferTo` into a slow browser.

```mermaid
flowchart TD
    A["Upload under stable key"] --> B{"Result observed"}
    B -->|Success| C["Publish export record"]
    B -->|Timeout or conflict| D["Check stored object"]
    B -->|Definite rejection| E["Record failure"]
    D -->|Expected object present| C
    D -->|Object absent| F["Retry same conditional write"]
    D -->|Different or unknown| G["Keep export unpublished"]
    F --> B
```
1. **Upload under stable key** reuses the key assigned to this export and sends a conditional write.
2. **Result observed** is the application's decision point. On success, **Publish export record** makes the export visible in the application. A definite rejection, such as a known permissions failure on the first and only attempt, goes to **Record failure** rather than an automatic retry loop.
3. A timeout or conflict goes to **Check stored object** because a previous attempt may have succeeded or a different writer may have used the key.
4. If the expected object is present, **Publish export record** can finish the interrupted workflow. If it is absent, **Retry same conditional write** sends another bounded attempt and returns to **Result observed**.
5. If the object is different or the application can't establish what happened, **Keep export unpublished** prevents customers from receiving an unverified artifact.

This recovery is a form of *reconciliation*: inspect durable state and decide how to complete work after an uncertain result. Persist the key and a way to identify the intended export before the first attempt. For example, compute a SHA-256 digest of the stable file and store it in the pending record; if you have to reconcile and don't have a suitable stored checksum to compare, retrieve the object and hash its bytes. Length alone is not enough to establish equality. Make the transition to ready repeatable too, so two workers can't publish contradictory outcomes.

Don't treat every failed `HEAD` as proof of absence. When an object doesn't exist, S3 can return `403` rather than `404` if the caller lacks `s3:ListBucket`. Treat a `403` as inconclusive unless you have separate evidence. A later conditional write still protects the key, but permission failures should not trigger an endless write loop. S3 can also return `409 ConditionalRequestConflict` during a conflicting operation; check state and keep any retries bounded.

For very large exports, consider *multipart upload*. It splits an object into numbered parts, each uploaded in a separate request, and then completes the upload using the recorded part identifiers and ETags. A failed part can be sent again without re-sending finished parts. `S3Client` exposes the operations as `createMultipartUpload`, `uploadPart`, `completeMultipartUpload`, and `abortMultipartUpload`. The extra state matters: keep the upload ID and successful part results if you need to resume. The single `putObject` in this lesson isn't a multipart upload.

Multipart uploads also need cleanup. Uploaded parts consume storage before the completed object becomes available. Abort a failed upload when you can, and configure a bucket lifecycle rule to abort abandoned incomplete uploads after a suitable interval. A *lifecycle rule* is a bucket-side instruction that acts on stored data or incomplete uploads over time. Bound concurrent parts, too: four parts in flight per export is quite different from four parts total when dozens of exports run at once.

**Key points**
- Stream or redirect large downloads instead of collecting whole objects in heap.
- Bound concurrency, connection waits, and deadlines separately.
- Reconcile an uncertain result by checking object identity, not just existence.
- Multipart upload reduces retry work per part but adds state and cleanup.

## What S3 Is NOT

```mermaid
flowchart TD
    A["Storage requirement"] --> B["Shared directories"]
    A --> C["Business transaction"]
    A --> D["Authorized direct download"]
    B --> E["Keys with prefixes"]
    C --> F["Pending and ready records"]
    D --> G["Private bucket and signed link"]
```
1. **Storage requirement** is the job the application needs done, not a promise that S3 behaves like another storage tool.
2. For **Shared directories**, **Keys with prefixes** organize exported files without assuming filesystem operations.
3. For a **Business transaction**, **Pending and ready records** let the application recover across independent S3 and database operations.
4. For an **Authorized direct download**, **Private bucket and signed link** lets the recipient fetch the file directly from S3 without making the bucket publicly readable.

### Not a Shared Filesystem

A file rename on a filesystem can make a completed file visible under its final name in one operation. In a general purpose S3 bucket, moving an object to a new key means copying it and deleting the old one. A crash can leave both keys. Publish your application record after the upload instead of uploading to a staging prefix and assuming a rename will make publication atomic.

Listing also works on names, not directory entries. `listObjectsV2` can return a page rather than all matches. Use the SDK paginator if you really need to enumerate a prefix. Don't list everything on each application request to find one known export.

```java
package com.example.storage;

import java.util.Objects;
import java.util.function.Consumer;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.ListObjectsV2Request;
import software.amazon.awssdk.services.s3.model.S3Object;

public class InvoicePrefixScan {

    private final S3Client client;

    public InvoicePrefixScan(S3Client client) {
        this.client = Objects.requireNonNull(client);
    }

    public void forEachObject(String bucket, String prefix, Consumer<S3Object> action) {
        var request = ListObjectsV2Request.builder()
                .bucket(bucket)
                .prefix(prefix)
                .build();
        client.listObjectsV2Paginator(request).contents()
                .forEach(action); // Requests more pages as iteration advances.
    }
}
```

Use that scan for an operational job, for example to find objects older than your reconciliation window that have no matching record. Give the job its own budget and permissions. The ordinary download already knows the exact key and doesn't need bucket listing permissions.

### Not a Business Database

Use a database to query exports by tenant, creation time, or state. Object metadata is useful when you already have an object key; it is not an index for those application queries. Persist a pending export record, upload the bytes, then mark the record ready. A worker can inspect old pending records after a crash. A separate cleanup job can deal with objects that the application will never publish.

Resist the temptation to add copies of the CSV to both stores to avoid thinking about failure. A second copy has a cost and still leaves you deciding which copy is authoritative. Make the database authoritative for access and publication. Make S3 authoritative for the published bytes. Define explicitly what recovery does when they disagree.

### Not an Authorization Shortcut

Don't make the bucket public because browsers cannot present your service's AWS credentials. Keep S3 Block Public Access enabled, and grant the service role only the required S3 actions on the relevant resources. For example, uploading and serving known keys need `s3:PutObject` and `s3:GetObject` on the relevant object resources. Prefix scans require `s3:ListBucket` on the bucket; give that permission only where listing is needed. A presigned URL uses the signer’s permissions; it cannot grant an action the signer is not allowed to perform.

Validate ownership before signing, not after the URL is returned. If the business needs to reevaluate access on every download request, proxy the content through an application endpoint that can perform that check. With a presigned link, changing a database entitlement doesn't, by itself, invalidate URLs already in circulation.

**Key points**
- Copy and delete are separate operations, not an atomic rename.
- Use database records for queries and publication state, and S3 for the bytes.
- Listing is a paginated bucket operation, not a prerequisite for reading a known key.
- Public access and a short-lived signed request are different access models.

## Putting It All Together

Give each invoice export one stable key and a durable pending record. Generate a completed CSV, upload it conditionally, and publish the record only when you have confirmed the expected object. On download, verify ownership and return a five-minute signed link unless there's a concrete reason for the service to carry the bytes. That makes the common path cheap without removing the option to inspect or transform content later.

```mermaid
flowchart LR
    A["Pending export"] --> B["Stable CSV file"]
    B --> C["Conditional upload"]
    C -->|Confirmed| D["Ready export"]
    C -->|Uncertain| E["Reconciliation job"]
    E -->|Expected object confirmed| D
    D --> F["Authorized download"]
    F --> G["Browser reads from S3"]
```
1. **Pending export** records the owner and stable object key before any write is attempted.
2. **Stable CSV file** provides the exact bytes for **Conditional upload** and lets the SDK or worker send those same bytes again.
3. A confirmed **Conditional upload** advances the record to **Ready export**. An uncertain result goes to **Reconciliation job**, which advances it only when the expected object is confirmed.
4. **Ready export** becomes available through **Authorized download**, where the service verifies the caller and issues the signed link.
5. **Browser reads from S3** means the browser uses that link for the data transfer, leaving the Java service out of the response body path.

Operate the workflow at both ends. Track upload failures, time spent uploading, the age of pending exports, and the number of active proxy downloads if you support them. Log the export ID, operation, result, and S3 request ID when available, but never the signed query string. The pending-record age is particularly useful: a worker can stop publishing while ordinary S3 request metrics still look healthy.

Account for stored bytes, requests, and transfers. Direct downloads remove a hop through the Java service, but they don't make S3 requests or data transfer free. Decide how long an invoice export remains useful and configure expiration to match that promise. If bucket versioning is enabled, old object versions can retain bytes after the current object is deleted; include them in the retention plan. Keep retention and database state aligned so a supposedly ready export doesn't point to an expired object.

Before shipping, test three cases with a private test bucket: a second write to the same key is rejected, an interrupted publish can be reconciled without creating a second export, and a caller from another tenant never receives a signed link. If you proxy downloads, also cancel one midway and verify that the upstream connection is released. The success case proves you can store a file. These cases prove the storage design holds up when a caller or an operation doesn't behave as planned.

**Key points**
- Allocate a stable key before upload and publish only after confirmation.
- Prefer a signed link when your service has no work to do on the response bytes.
- Monitor pending exports as well as S3 requests, and test interruption and access boundaries.
- Align object expiration, old-version cleanup, and the retention promise your application makes.
