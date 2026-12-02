# File Uploads and Downloads

At 4 p.m., a support engineer asks a customer to attach a diagnostic bundle to a ticket. The first implementation reads the upload into a `byte[]` and writes it to a directory. It works for a 2 MiB bundle on a developer’s laptop.

When several customers send 40 MiB bundles at once, those arrays compete for Java heap space. The servlet container is already holding or staging the incoming data, so the application adds a second cost just to move bytes from one place to another.

Downloads have a different failure mode. A slow connection can keep a response open long after the application finds the file. And if the download URL works for anyone who knows it, a customer can retrieve a bundle that belongs to someone else.

The revised endpoint copies uploads without allocating a whole-file array, publishes each file under a server-generated ID, and checks ownership on every download. It also makes a clear promise: a partially written file never becomes downloadable. A complete file can already be published even if the client never receives the success response.

**A file transfer endpoint accepts or returns binary data over HTTP while controlling who can access it, how much can be transferred, and when an uploaded file becomes visible.**

## Design the Transfer Before Writing the Controller

A browser typically uploads files as `multipart/form-data`: a request body split into named parts by a delimiter called a *boundary*. Each part has its own headers and content. Our client sends one part named `file`. Its filename and media type describe what the client claims it sent; they do not establish identity or prove what the bytes contain.

A download is simpler on the wire. The body is the file itself. `Content-Type` tells the client how to interpret the bytes, and `Content-Disposition: attachment` suggests saving them rather than displaying them inline. This example accepts arbitrary diagnostic bytes, serves them as `application/octet-stream`, and supplies a fixed download name. It neither trusts nor stores the submitted filename.

*Staging* means writing bytes to a temporary location before making them visible to readers. Here the servlet container may stage the incoming part, and the application stages a second copy in its storage directory. The second copy lets the application decide when to publish the file by moving it to its final path. A *storage key* is the server’s identifier for the file; here it is a random UUID, scoped to the authenticated account.

```mermaid
flowchart LR
    A["Client"] --> B["Multipart parser"]
    B --> C["Application staging file"]
    C --> D["Published file"]
    E["Download request"] --> F["Owner lookup"]
    F -->|Found| D
    F -->|Missing| G["404 response"]
```
1. **Client** sends a named file part to **Multipart parser**, which separates the file bytes from the enclosing HTTP body.
2. **Multipart parser** makes the part available to the application, which copies the bytes into **Application staging file**. An interrupted copy stays outside the download path.
3. **Application staging file** becomes **Published file** only after the copy succeeds and the move completes.
4. **Download request** triggers **Owner lookup** using both the authenticated account and the requested UUID.
5. When **Owner lookup** finds the account’s **Published file**, the server can return its bytes. When it does not, it sends **404 response** without revealing whether another account owns that UUID.

The contract is `POST /attachments` to upload and `GET /attachments/{id}` to download. A successful upload returns `201 Created` and a `Location` header. A download returns the file, not a JSON object containing the bytes. The client can follow `Location` using the same credentials. An upload is not automatically safe to open just because it is complete.

Keep this design for cases where the application needs to own the transfer and one local filesystem is appropriate. If the workload needs replicas to share files or pushes large volumes over slow connections, the right answer may be to have the application authorize the transfer without carrying the bytes. The storage example below deliberately does not solve that deployment problem.

**Key points**
- Multipart is an upload envelope; the download body is the file itself.
- A submitted filename is input, not a storage path or a media-type guarantee.
- Publish only after the copy completes, and authorize every read independently.

## Implement the Upload and Download

Use `spring-boot-starter-webmvc` in the Boot application. The code assumes an existing security configuration that authenticates both routes and exposes a `Principal` whose name is a stable, unique account identifier across the configured identities. Never take the account identifier from a form field or a request header supplied by the caller. Keep the application’s normal request protection in place, including cross-site request forgery protection for browser sessions where applicable.

Start with two independent limits. A *file size limit* applies to an individual uploaded file. A *request size limit* applies to the entire multipart body, including its boundaries, part headers, and any other parts. The example gives a 50 MiB file room within a 52 MiB request. A *file size threshold* controls when uploaded file parts are written to disk rather than kept in memory; zero requests disk-backed handling for file parts, not zero memory use for the request.

```yaml
spring:
  servlet:
    multipart:
      max-file-size: 50MB
      max-request-size: 52MB
      file-size-threshold: 0B
      location: "${UPLOAD_TMP}"
app:
  attachments:
    directory: "${ATTACHMENT_DIR:./var/attachments}"
```

Set `UPLOAD_TMP` to an absolute path, create that directory before starting the app, and give the app write access. Tomcat resolves relative multipart locations against the servlet context's temporary directory. The store creates its own root. Keep both directories outside anything your web server serves directly. The multipart directory holds container-owned temporary data; the attachment directory holds application-owned files. They can be on different filesystems because publication moves files only within the attachment directory, not from the multipart directory.

Here is the tempting shortcut. It is valid Java, but neither line belongs in this endpoint:

```java
package com.example.attachments;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

import org.springframework.web.multipart.MultipartFile;

final class UnsafeAttachmentCopy {

    static void copy(MultipartFile file, Path directory) throws IOException {
        byte[] contents = file.getBytes(); // Allocates an array for the entire file.
        Files.write(directory.resolve(file.getOriginalFilename()), contents); // Trusts a client path.
    }
}
```

`Path.resolve` does not make hostile input safe. A filename can contain path segments that escape the directory, and an absolute path can replace the base path entirely. Even if every filename were a simple basename, two customers could submit `diagnostics.zip` and collide. Use a generated UUID for the file and derive the directory name from the trusted account identity rather than placing that identity directly in a filesystem path.

```mermaid
flowchart LR
    A["Authenticated account"] --> B["Account directory"]
    C["File part"] --> D["Temporary file"]
    B --> D
    D -->|Copy and atomic move succeed| E["UUID file"]
    D -->|Stream, copy, or move fails| F["Attempt to delete temporary file"]
```
1. **Authenticated account** determines **Account directory**. The store hashes the trusted identifier into a fixed-format directory name; hashing here is for path construction, not authorization.
2. **File part** supplies an input stream for **Temporary file**. **Account directory** supplies its location so the temporary and final files are on the same filesystem.
3. Once the copy finishes and the part's input stream closes successfully, the store atomically moves **Temporary file** to **UUID file**. The move publishes the completed file at the path downloads use.
4. If opening or closing the stream, copying, or moving fails, **Attempt to delete temporary file** represents the store's attempt to remove the unpublished staging file. The request fails rather than returning a download URL.

The store requires an *atomic move*: readers see either no file at the final path or the completed file there, not a partially copied destination. If the storage provider cannot perform that move, the upload fails. This is a visibility guarantee, not a guarantee that data survives sudden power loss.

```java
package com.example.attachments;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.Optional;
import java.util.UUID;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.multipart.MultipartFile;

@Component
public final class AttachmentStore {

    private final Path root;

    public AttachmentStore(
            @Value("${app.attachments.directory}") String directory) throws IOException {
        this.root = Files.createDirectories(Path.of(directory).toAbsolutePath().normalize());
    }

    public UUID save(String account, MultipartFile file) throws IOException {
        Path directory = Files.createDirectories(accountDirectory(account));
        UUID id = UUID.randomUUID();
        Path target = directory.resolve(id.toString());
        Path staged = Files.createTempFile(directory, ".upload-", ".part");

        try {
            try (InputStream input = file.getInputStream()) {
                Files.copy(input, staged, StandardCopyOption.REPLACE_EXISTING); // No whole-file array.
            }
            Files.move(staged, target, StandardCopyOption.ATOMIC_MOVE); // Publish after the copy.
            return id;
        } catch (IOException | RuntimeException failure) {
            try {
                Files.deleteIfExists(staged);
            } catch (IOException | RuntimeException cleanupFailure) {
                failure.addSuppressed(cleanupFailure);
            }
            throw failure;
        }
    }

    public Optional<Path> find(String account, UUID id) {
        Path path = accountDirectory(account).resolve(id.toString());
        return Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)
                ? Optional.of(path)
                : Optional.empty();
    }

    private Path accountDirectory(String account) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(account.getBytes(StandardCharsets.UTF_8));
            return root.resolve(HexFormat.of().formatHex(digest));
        } catch (NoSuchAlgorithmException failure) {
            throw new IllegalStateException("SHA-256 unavailable", failure);
        }
    }
}
```

`find` computes the path under the caller’s own directory. That is the ownership check in this storage model. The directories must be writable only by the trusted application or trusted operators. Checking that the final path is a regular file does not secure a directory tree that an attacker can rewrite. The sample never changes a published file in place or deletes one during a download. Adding deletion requires deciding what should happen to a read already in progress.

The controller also handles *byte ranges*: a client can request a segment instead of the whole file by sending a `Range` header. The method returns `200 OK` with a file-backed Spring `Resource`, an object that can supply a stream to the file. It leaves the response length unset so Spring MVC can calculate the correct length for the body it actually sends.

```java
package com.example.attachments;

import java.io.IOException;
import java.net.URI;
import java.nio.file.Path;
import java.security.Principal;
import java.util.UUID;

import org.springframework.core.io.FileSystemResource;
import org.springframework.core.io.Resource;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/attachments")
public final class AttachmentController {

    private final AttachmentStore store;

    public AttachmentController(AttachmentStore store) {
        this.store = store;
    }

    @PostMapping(consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    public ResponseEntity<Void> upload(
            @RequestParam("file") MultipartFile file, Principal principal) throws IOException {
        if (file.isEmpty()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "File must not be empty");
        }

        UUID id = store.save(principal.getName(), file);
        return ResponseEntity.created(URI.create("/attachments/" + id)).build();
    }

    @GetMapping("/{id}")
    public ResponseEntity<Resource> download(@PathVariable("id") UUID id, Principal principal) {
        Path path = store.find(principal.getName(), id)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));

        return ResponseEntity.ok()
                .contentType(MediaType.APPLICATION_OCTET_STREAM)
                .header(HttpHeaders.CONTENT_DISPOSITION,
                        ContentDisposition.attachment().filename("diagnostics.bin").build().toString())
                .header(HttpHeaders.CACHE_CONTROL, "no-store")
                .body(new FileSystemResource(path)); // MVC opens the resource when writing the body.
    }
}
```

`Cache-Control: no-store` tells HTTP caches not to store the response. It cannot stop a recipient from saving the file. The relative `Location` assumes the app is mounted at the origin root. If you deploy it under a path prefix, build and test the location for that deployment rather than returning a link that points outside the application.

**Key points**
- Set both a per-file limit and a whole-request limit.
- Copy from an input stream, close it, then publish by moving the staged file.
- Use a file-backed `Resource` for downloads and let MVC size the actual response.

## Under the Hood

### Startup: Two Pieces Configure One Parser

At startup, Boot’s `MultipartAutoConfiguration` binds `spring.servlet.multipart` settings to `MultipartProperties`. In the default setup it supplies a `MultipartConfigElement`, the Servlet API object that carries the limits, temporary location, and threshold, and a `StandardServletMultipartResolver`, Spring MVC’s adapter for Servlet multipart support. Those pieces have different jobs: the servlet registration receives the multipart configuration, and `DispatcherServlet` finds the resolver under the bean name `multipartResolver`. The resolver does not implement a separate parser with a competing set of limits.

The application also constructs `AttachmentStore` and injects it into `AttachmentController`. The store creates its storage root at startup. It does not allocate a staging file until a request calls `save`. Conversely, setting `spring.servlet.multipart.location` tells the container where to stage parts; it does not set the application store’s root.

### Upload: Parse, Adapt, Copy, Publish, Clean Up

With default eager resolution, MVC obtains the parsed parts during dispatch, before selecting the handler. Its call to `getParts()` triggers parsing if the container has not already parsed the body, for example because an earlier filter accessed request parameters. This distinction matters when an upload is rejected. The controller’s empty-file check can reject a successfully parsed empty part. It cannot stop the container from accepting and parsing a body that fails a multipart size limit.

```mermaid
sequenceDiagram
    participant D as Dispatch
    participant R as Resolver
    participant T as Tomcat
    participant C as Controller
    participant S as Store
    D->>R: Resolve multipart
    R->>T: Request getParts
    T-->>R: Parsed parts
    R-->>D: Wrapped request
    D->>C: Invoke with file argument
    C->>S: Save account and file
    S->>T: Open part input stream
    T-->>S: Return part input stream
    S->>S: Copy, close, then move
    S-->>C: Return file ID
    C-->>D: Return 201 and Location
    D->>R: Clean up multipart
    R->>T: Delete parsed parts
```
1. **Dispatch**, `DispatcherServlet`, sees a multipart request and asks **Resolver**, `StandardServletMultipartResolver`, to resolve it before selecting and invoking the upload handler.
2. **Resolver** creates a `StandardMultipartHttpServletRequest`. With eager resolution, construction calls `HttpServletRequest.getParts()` on the request backed by **Tomcat**.
3. **Tomcat** parses the multipart body under the servlet multipart settings if it has not already done so, and returns a collection of `jakarta.servlet.http.Part` objects. A file part can be backed by a temporary file rather than a Java array.
4. **Resolver** wraps those parts and returns the wrapped request to **Dispatch**. Spring indexes file parts in a multivalue map by part name, so repeated fields can retain more than one file.
5. **Dispatch** invokes **Controller** through MVC’s handler adapter. `RequestParamMethodArgumentResolver` resolves `@RequestParam("file")` to the `MultipartFile` for that name. A missing required part fails argument resolution instead of calling `upload` with a null file.
6. **Controller** checks that the file is nonempty and calls **Store** with the authenticated account and file. This is where application-owned storage begins.
7. **Store** calls `MultipartFile.getInputStream()`. The Servlet-backed implementation delegates to `Part.getInputStream()`, so **Tomcat** supplies a stream from the parsed part’s backing storage.
8. **Store** copies the supplied bytes, closes the input, and atomically moves its staging file. It returns the ID to **Controller** only after publication succeeds.
9. **Controller** returns `201` and `Location` through **Dispatch**. MVC’s return-value infrastructure applies them to the servlet response.
10. **Dispatch** asks **Resolver** to clean up the resolved multipart request. **Resolver** calls `Part.delete()` on the parsed parts managed by **Tomcat**. The published file remains because it is an independent, application-owned copy.

The diagram shows the successful path. If parsing fails, there is no `MultipartFile` argument to use. If copying fails, the store attempts its own staging cleanup and MVC still has the resolved multipart data to clean up. This is why passing a `MultipartFile` to a job that may start after the response is unsafe: the part belongs to the request. Pass a published identifier or another durable handoff instead.

These calls run on the servlet request thread for this synchronous endpoint. The parser can wait for the client to send more data, and the store can wait for the disk to accept writes. When file parts are disk-backed, the container’s part and the application’s staging file can coexist. Not allocating a file-sized heap array does not make either waiting or disk use disappear.

### Download: Select a Body Writer, Then Open the File

The download method returns before the file is opened for reading. `HttpEntityMethodProcessor`, MVC’s return-value handler for `ResponseEntity`, applies the response status and headers. The message-converter path then decides how to turn the body object into response bytes.

```mermaid
sequenceDiagram
    participant C as Controller
    participant M as MVC
    participant W as Writer
    participant F as Resource
    participant R as Response
    C-->>M: Return 200 and resource
    alt No Range header
        M->>W: Write full resource
        W->>F: Open file stream
        W->>R: Copy full file
    else Valid satisfiable range
        M->>R: Set status to 206
        M->>F: Read resource length
        M->>W: Write resource regions
        W->>F: Open resource stream
        W->>R: Write range headers and bytes
    end
```
1. **Controller** returns the file-backed resource and initial `200` status to **MVC**. The account lookup has already succeeded; the resource points to a file rather than holding its contents.
2. With no `Range` header, **MVC** selects `ResourceHttpMessageConverter` as **Writer**. **Writer** opens the file through **Resource**, copies it to the servlet output stream in **Response**, and closes the input stream.
3. With a `Range` header on a `200` response, **MVC** sets the status to `206 Partial Content` on **Response**, then uses **Resource** length to translate the request into `ResourceRegion` objects, each describing a byte offset and count. If that translation fails, MVC switches the status to `416`. For a satisfiable range it selects `ResourceRegionHttpMessageConverter` as **Writer**.
4. **Writer** opens the stream from **Resource** and writes the selected bytes to **Response**. A single range gets a `Content-Range` header. Multiple ranges, when returned, are separated into a `multipart/byteranges` response with range information for each part.

An unsatisfiable range can produce `416 Range Not Satisfiable` rather than a truncated success. Range handling here comes from returning a suitable `Resource` with an initial `200` status; the controller does not parse the header. A bare `InputStreamResource` is not an interchangeable replacement for this use case. A file-backed resource has a known length and can open fresh streams.

There is no background download thread in the sample. The converter writes on the request thread. When the client or network cannot take bytes fast enough, output buffers fill and writes can wait. Once the response is *committed*—the status and headers have been sent—a failure reading the file cannot be turned into a clean JSON error response. The client may instead see a broken or incomplete download.

### See It Yourself

Set breakpoints in `DispatcherServlet.checkMultipart`, `StandardServletMultipartResolver.resolveMultipart`, and `AttachmentStore.save`. Upload a file and inspect the call order: the resolver runs first, and the controller receives a resolved argument before `save` opens an input stream. Set a breakpoint in `StandardServletMultipartResolver.cleanupMultipart` to see that it runs after the synchronous handler returns.

For a full download, break in `ResourceHttpMessageConverter.writeContent`; for a valid range, break in `ResourceRegionHttpMessageConverter.writeInternal`. Inspect the response headers as well as the breakpoint: a successful request for bytes `0-15` of a larger file should return `206` and a `Content-Range` beginning with `bytes 0-15/`. The final section gives commands to exercise both paths.

**Key points**
- Boot configures Servlet multipart handling; Tomcat parses the request and Spring adapts its parts.
- The controller is too late to prevent eager parsing of an oversized upload.
- MVC writes the resource after the controller returns and can serve ranges without controller code.
- Bounded memory use does not eliminate request-thread waits or temporary disk use.

## Set Limits for Production

Put limits where resources are consumed. A *reverse proxy* sits in front of the application and forwards requests. Its body limit and timeouts can reject a request before the app sees it. The servlet limits protect multipart parsing when the request reaches Tomcat. An *account quota* limits the data one customer can keep; a per-request limit cannot stop that customer from sending thousands of individually valid files.

```mermaid
flowchart TD
    A["Incoming upload"] --> B["Proxy enforces ingress limits"]
    B -->|Limit violated| C["Proxy rejects or aborts transfer"]
    B -->|Bytes forwarded| D{"Servlet parses within limits"}
    D -->|No| E["Application or container rejects request"]
    D -->|Yes| F{"Storage capacity available"}
    F -->|No| G["Reject without publishing"]
    F -->|Yes| H["Copy and publish"]
```
1. **Incoming upload** first reaches **Proxy enforces ingress limits**. A proxy that rejects before forwarding can spare the app any work; a streaming proxy can forward bytes before a limit is violated.
2. On **Limit violated**, **Proxy rejects or aborts transfer**. MVC cannot format an error for a request that the proxy never forwarded.
3. As **Bytes forwarded** reach Tomcat, **Servlet parses within limits** applies the per-file and whole-request constraints.
4. On **No**, **Application or container rejects request**. A size failure surfaced to MVC as `MaxUploadSizeExceededException` carries HTTP status `413`; not every early rejection passes through MVC.
5. On **Yes**, **Storage capacity available** represents the quota and capacity controls a production deployment needs. At this stage parser storage may already have been used, so this check cannot protect that earlier step.
6. On **No**, **Reject without publishing** preserves the file-visibility contract. On **Yes**, **Copy and publish** writes the app-owned copy. A real write can still fail after admission, so cleanup and error handling remain necessary.

The sample enforces parser limits and surfaces write failures; it does not reserve capacity or implement quotas. Checking free disk space once is not a reservation: concurrent uploads can all see the same available bytes. For a concrete budget, ten concurrent 50 MiB uploads can approach 500 MiB of parser staging plus another 500 MiB of application staging while copies overlap, before counting retained files. If the paths are on different volumes, budget each separately. Plan for cleanup of abandoned `.part` files after a process crash; an age-based cleanup job must leave active copies alone.

Avoid treating every storage error as a client mistake. A nonexistent attachment is `404`; a disk that is full during an upload is an operational failure. The sample lets that write failure surface as a server error and does not send `201`. Monitor rejection counts by layer, active transfers, available bytes on both volumes, and transfer duration. Measure downloads through body completion, not just controller return. Do not put account IDs or attachment UUIDs in metric labels: each distinct value creates another time series.

The bytes may be hostile even when the uploader is authenticated. If you must inspect files for policy or malware, keep files inaccessible until that check succeeds. Do not unpack a diagnostic archive on the request thread just to verify it; a small archive can expand into a large amount of data. If you later add extraction, give it its own limits on expanded size, entry count, and destination paths. Serving opaque bytes as an attachment reduces accidental inline rendering; it does not make the bytes safe.

Finally, local storage ties retrieval to the instance or shared filesystem that owns the file. If one replica accepts the upload and another receives the download, a healthy deployment can return `404` simply because the second replica has no copy. Shared object storage—a service that stores byte blobs by key—can separate application replicas from file durability. A *signed URL* grants time-limited access to a specific object operation. If you use one, authorize before issuing it, keep its lifetime short, and treat it as a credential. Also decide how unfinished uploads are cleaned up and when an object becomes visible to readers. Moving the bytes off the Java server does not remove the need for those decisions.

**Key points**
- Proxy, parser, and storage limits protect different resources; configure and observe each layer.
- Budget both temporary copies and retained files before admitting concurrent uploads.
- With multiple replicas, decide where the source of truth lives before exposing download links.

## What File Uploads and Downloads Are NOT

```mermaid
flowchart LR
    A["Transfer works"] --> B["Heap is bounded"]
    A --> C["File has an ID"]
    A --> D["Bytes were published"]
    B --> E["Thread can still wait"]
    C --> F["Ownership still required"]
    D --> G["Durability still required"]
```
1. **Transfer works** can mean **Heap is bounded** with respect to the size of each file, because the app copies in chunks. **Thread can still wait** for input, disk, or network output.
2. **Transfer works** can mean **File has an ID**, because the app allocated a UUID. **Ownership still required** means the server checks the authenticated account on each read rather than treating that UUID as permission.
3. **Transfer works** can mean **Bytes were published**, because the atomic move completed. **Durability still required** means a separate storage and recovery design must protect those bytes from losing the process, node, or volume.

### Not a Nonblocking Pipeline

Here, *streaming* means copying bytes incrementally instead of building one array. It does not mean the servlet thread can do other work while an I/O operation waits. Switching to MVC’s `StreamingResponseBody`, a callback that writes directly to the response output stream, changes where body writing runs when MVC uses asynchronous handling; it does not make blocking writes nonblocking. It also does not give you the file-backed `Resource` path’s automatic range handling. Use it when you actually need to generate bytes as you write, not simply because your response is large.

### Not Authorization by Obscurity

An unguessable UUID helps avoid collisions and makes enumeration harder. It does not prove who made the request. URLs can appear in logs, shared messages, browser history, and support tickets. The lookup must be scoped by account before MVC opens a resource, including for a `Range` request. The same check protects the first 16 bytes and the entire file.

### Not a Durable Workflow

An atomic move says when readers can see a file. It does not atomically update a database row, record a scan decision, or preserve the bytes if the underlying storage fails. Once you add a database record, think through failures in both orders: a published file without a row, and a row pointing to a missing file. Make retrieval depend on an explicit ready state and arrange to reconcile leftovers. A database transaction alone cannot roll back a filesystem move.

**Key points**
- Incremental copying controls allocation, not I/O concurrency.
- A file identifier is not permission to read the file.
- Atomic publication and durable workflow state solve different problems.

## Putting It All Together

Exercise the upload, whole-file download, partial download, and denial paths against a running app. A controller-only test can check the mapping and response headers, but it does not prove that the deployed proxy and Tomcat enforce the same limits. Use a real HTTP request against the running stack for that. The commands below assume the app is mounted at the origin root and accepts bearer credentials; set `TOKEN` and `OTHER_TOKEN` to valid credentials for different accounts in that setup.

```mermaid
flowchart LR
    A["Upload sample"] --> B["Read Location"]
    B --> C["Compare full download"]
    C --> D["Request first 16 bytes"]
    D --> E["Retry as another account"]
    E --> F["Send oversized file"]
```
1. **Upload sample** sends a named multipart file part as the first account.
2. **Read Location** takes the server-assigned download path from the `201` response instead of guessing an ID from the original filename.
3. **Compare full download** retrieves that path using the same account and compares the returned bytes with the original file.
4. **Request first 16 bytes** sends a `Range` header to the same path, testing the converter’s partial-response path.
5. **Retry as another account** verifies that a valid credential for a different account does not grant access to the uploaded file.
6. **Send oversized file** exercises request rejection in the running stack. The effective limit is set by the first relevant layer to reject the request.

For a local run, prepare the multipart directory and launch the app with `UPLOAD_TMP` set to its absolute path. Use a sample longer than 16 bytes so the range response is smaller than the original.

```bash
export UPLOAD_TMP="$PWD/var/multipart"
mkdir -p "$UPLOAD_TMP"
```

Start the app with that environment, then run:

```bash
base=http://localhost:8080
printf 'connection reset while reading diagnostic stream\n' > diagnostics.txt
curl --fail --silent --show-error --dump-header upload.headers --output /dev/null \
  -H "Authorization: Bearer ${TOKEN:?set TOKEN}" \
  -F 'file=@diagnostics.txt' "$base/attachments"

cat upload.headers
location=$(awk 'tolower($1) == "location:" { sub(/\r$/, "", $2); print $2 }' upload.headers)
test -n "$location" || exit 1
```

Expect `201` and a `Location` beginning with `/attachments/`. Ask for the whole file first. A successful `cmp` produces no output. Then ask for a range and inspect both the headers and the returned length.

```bash
curl --fail --silent --show-error --output downloaded.bin \
  -H "Authorization: Bearer $TOKEN" "$base$location"
cmp diagnostics.txt downloaded.bin

curl --fail --silent --show-error --dump-header range.headers --output first.bin \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Range: bytes=0-15' "$base$location"
cat range.headers
wc -c < first.bin
```

The range response should have status `206`, include a `Content-Range` header for bytes `0-15`, and contain 16 bytes. If a proxy is present, run this test through its public route too; testing only `localhost` does not check whether intermediaries preserve the request header and response semantics.

```bash
curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
  -H "Authorization: Bearer ${OTHER_TOKEN:?set OTHER_TOKEN}" \
  "$base$location"

dd if=/dev/zero of=oversized.bin bs=1048576 count=51
curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
  -H "Authorization: Bearer $TOKEN" \
  -F 'file=@oversized.bin' "$base/attachments"
```

The other account should receive `404`. The 51 MiB upload exceeds the 50 MiB per-file limit while leaving room below the configured 52 MiB request limit for the multipart envelope. Expect it to be rejected, typically with `413` when the failure is reported as a size-limit response. If a proxy rejects it first, that proxy controls what the client sees. Confirm there is no successful `Location` and no new published file.

The final acceptance check is operational: test with multiple simultaneous uploads and slow downloads, then observe request occupancy and both storage locations. If the reachable limits are lower than the product requires, change the transfer architecture before raising every limit. More room for each request can also mean more damage from each stalled or abandoned transfer.

**Key points**
- Verify the exact bytes, response headers, and access denial over real HTTP.
- Test rejection through the same network path customers use.
- Size the system for concurrent and slow transfers, not just one successful upload.
